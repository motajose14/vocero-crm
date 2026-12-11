import dns from "node:dns/promises";
import net from "node:net";

/**
 * Consulta on-demand de páginas públicas autorizadas por la configuración.
 *
 * La URL llega del modelo, pero solo se acepta si es literalmente una de las
 * URLs extraídas de la Knowledge Base o del perfil del agente. El cliente no
 * participa en esa lista, y cada salto de redirección vuelve a validarla.
 */

export const MAX_WEB_BYTES = 512 * 1024;
export const MAX_WEB_TEXT_CHARS = 40_000;
export const WEB_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const URL_PATTERN = /https?:\/\/[^\s<>"'`)\]}]+/gi;

export type WebPageError =
  | "not_allowed"
  | "bad_url"
  | "blocked_address"
  | "unreachable"
  | "timeout"
  | "too_large"
  | "not_html"
  | "not_found";

type AllowedUrl = {
  normalized: string;
  host: string;
  path: string;
  protocol: string;
};

type PageResult =
  | { ok: true; url: string; title: string | null; text: string }
  | { ok: false; code: WebPageError };

/** Extrae URLs http(s) de un texto configurado, normalizadas y sin duplicados. */
export function extractAllowedUrls(...sources: (string | null | undefined)[]): string[] {
  const urls = new Map<string, AllowedUrl>();
  for (const source of sources) {
    if (!source) continue;
    for (const match of source.match(URL_PATTERN) ?? []) {
      const parsed = safeUrl(match);
      if (!parsed) continue;
      const allowed = toAllowedUrl(parsed);
      if (allowed) urls.set(allowed.normalized, allowed);
    }
  }
  return [...urls.values()].map((u) => u.normalized);
}

/** ¿Es exactamente una URL de la lista configurada, sin ampliar su alcance? */
export function isAllowedUrl(url: string, allowedUrls: string[]): boolean {
  const candidate = safeUrl(url);
  if (!candidate) return false;
  const candidateKey = candidate.origin + candidate.pathname;
  return allowedUrls.some((source) => {
    const allowed = safeUrl(source);
    return !!allowed && allowed.origin + allowed.pathname === candidateKey;
  });
}

/** Comprueba una URL sin resolver DNS. `test` inyecta resolución para tests. */
export async function checkUrlSafety(
  rawUrl: string,
  test?: { resolve?: (host: string) => Promise<string[]> }
): Promise<WebPageError | null> {
  const parsed = safeUrl(rawUrl);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return "bad_url";
  }
  if (parsed.username || parsed.password || parsed.hostname.includes(":")) return "bad_url";
  const hostname = parsed.hostname.toLowerCase();
  const literal = net.isIP(hostname);
  if (literal) return isPrivateAddress(hostname) ? "blocked_address" : null;
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return "blocked_address";
  try {
    const addresses = await (test?.resolve ?? ((host: string) => dns.resolve4(host).catch(() => []) as Promise<string[]>))(hostname);
    if (!addresses.length) return "blocked_address";
    return addresses.some((address) => isPrivateAddress(address)) ? "blocked_address" : null;
  } catch {
    return "blocked_address";
  }
}

/**
 * Descarga y convierte una página autorizada. `fetchImpl` y `test` permiten
 * probar límites y validación sin red.
 */
export async function fetchWebPage(
  requestedUrl: string,
  allowedUrls: string[],
  options: {
    fetchImpl?: typeof fetch;
    test?: { resolve?: (host: string) => Promise<string[]> };
  } = {}
): Promise<PageResult> {
  let current = safeUrl(requestedUrl);
  if (!current || !isAllowedUrl(requestedUrl, allowedUrls)) {
    return { ok: false, code: "not_allowed" };
  }
  const doFetch = options.fetchImpl ?? fetch;
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
    const safety = await checkUrlSafety(current.toString(), options.test);
    if (safety) return { ok: false, code: safety };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEB_TIMEOUT_MS);
    try {
      const response = await doFetch(current, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: { Accept: "text/html,application/xhtml+xml", "User-Agent": "VoceroCRM/1.6.0" },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) return { ok: false, code: "bad_url" };
        const next = safeUrl(new URL(location, current).toString());
        if (!next || !isAllowedUrl(next.toString(), allowedUrls)) {
          return { ok: false, code: "not_allowed" };
        }
        current = next;
        continue;
      }
      if (response.status === 404) return { ok: false, code: "not_found" };
      if (!response.ok) return { ok: false, code: "unreachable" };
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!contentType.startsWith("text/html") && !contentType.startsWith("application/xhtml+xml")) {
        return { ok: false, code: "not_html" };
      }
      const declared = Number(response.headers.get("content-length") || 0);
      if (Number.isFinite(declared) && declared > MAX_WEB_BYTES) return { ok: false, code: "too_large" };
      const bytes = await readBoundedBody(response, MAX_WEB_BYTES);
      if (bytes === null) return { ok: false, code: "too_large" };
      const decoded = decodeHtml(bytes, response.headers.get("content-type"));
      return { ok: true, url: current.toString(), ...htmlToText(decoded) };
    } catch {
      return { ok: false, code: controller.signal.aborted ? "timeout" : "unreachable" };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, code: "bad_url" };
}

function safeUrl(value: string): URL | null {
  try {
    const url = new URL(value.trim().replace(/[),.;]+$/, ""));
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password || url.hostname.includes(":")) return null;
    return url;
  } catch {
    return null;
  }
}

function normalizeUrl(url: URL): URL {
  const copy = new URL(url.toString());
  copy.hash = "";
  copy.search = "";
  copy.hostname = copy.hostname.toLowerCase();
  if ((copy.protocol === "http:" && copy.port === "80") || (copy.protocol === "https:" && copy.port === "443")) copy.port = "";
  return copy;
}

function toAllowedUrl(url: URL): AllowedUrl | null {
  if (url.username || url.password || url.hostname.includes(":")) return null;
  return {
    normalized: normalizeUrl(url).toString(),
    host: url.hostname.toLowerCase(),
    path: url.pathname,
    protocol: url.protocol,
  };
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<Buffer | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
}

function decodeHtml(bytes: Buffer, contentType: string | null): string {
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType ?? "")?.[1]?.toLowerCase();
  const encodings: BufferEncoding[] = charset === "utf-8" || charset === "utf8" ? ["utf8"] : charset === "iso-8859-1" || charset === "latin1" ? ["latin1"] : ["utf8", "latin1"];
  for (const encoding of encodings) {
    const decoded = bytes.toString(encoding);
    if (!decoded.includes("\uFFFD")) return decoded;
  }
  return bytes.toString("utf8");
}

export function htmlToText(html: string): { title: string | null; text: string } {
  let document = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|template|svg|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(nav|header|footer|aside|form|dialog)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|table|ul|ol)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<\/td>/gi, " | ")
    .replace(/<[^>]+>/g, " ");
  document = decodeEntities(document);
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() || null;
  const text = document
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_WEB_TEXT_CHARS);
  return { title: title ? decodeEntities(title).slice(0, 200) : null, text };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

export function isPrivateAddress(address: string): boolean {
  const ip = address.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
    const a = parts[0] as number;
    const b = parts[1] as number;
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a >= 224 && a <= 255);
  }
  if (net.isIPv6(ip)) {
    const lower = ip.split("%")[0] ?? "";
    if (lower === "::1" || lower === "::" || lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("ff")) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped?.[1]) return isPrivateAddress(mapped[1]);
    const segments = lower.split(":").filter(Boolean);
    const last = segments[0];
    if (segments.length === 1 && last?.includes(".")) return isPrivateAddress(last);
  }
  return false;
}
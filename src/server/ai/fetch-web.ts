import dns from "node:dns/promises";
import net from "node:net";
import { getEnv } from "@/lib/env";

/**
 * Consulta on-demand de páginas públicas autorizadas por la configuración.
 *
 * La URL llega del modelo, pero solo se acepta si es literalmente una de las
 * URLs extraídas de la Knowledge Base o del perfil del agente. El cliente no
 * participa en esa lista, y cada salto de redirección vuelve a validarla.
 */

export const MAX_WEB_BYTES = 4096 * 1024;
export const MAX_WEB_TEXT_CHARS = 40_000;
export const WEB_TIMEOUT_MS = 10_000;
/** Web Data API de Decodo. Solo se usa con BUSQUEDA_WEB=decodo y su clave. */
export const DECODO_ENDPOINT = "https://data.decodo.com/v1/scrape";
/** Decodo agrega una ida y vuelta a un tercero (y a veces renderiza JS): más margen. */
export const DECODO_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 3;
const URL_PATTERN = /https?:\/\/[^\s<>"'`)\]}]+/gi;

/** Cada paso de la consulta queda en el log del servidor para poder diagnosticarla. */
function trace(message: string): void {
  console.log(`[agente-web] ${message}`);
}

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
  | { ok: false; code: WebPageError; detail?: string };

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
  if (literal) {
    const privateLiteral = isPrivateAddress(hostname);
    if (privateLiteral) trace(`DNS ${hostname} → dirección privada, bloqueada`);
    return privateLiteral ? "blocked_address" : null;
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    trace(`DNS ${hostname} → localhost, bloqueada`);
    return "blocked_address";
  }
  try {
    const addresses = await (test?.resolve ?? ((host: string) => dns.resolve4(host).catch(() => []) as Promise<string[]>))(hostname);
    if (!addresses.length) {
      trace(`DNS ${hostname} → sin registros A, bloqueada`);
      return "blocked_address";
    }
    const privateAddress = addresses.find((address) => isPrivateAddress(address));
    if (privateAddress) {
      trace(`DNS ${hostname} → ${privateAddress} (privada), bloqueada`);
      return "blocked_address";
    }
    trace(`DNS ${hostname} → ${addresses.join(", ")}`);
    return null;
  } catch (error) {
    trace(`DNS ${hostname} → ${describeError(error)}`);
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
  const startedAt = Date.now();
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
    const safety = await checkUrlSafety(current.toString(), options.test);
    if (safety) return { ok: false, code: safety };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEB_TIMEOUT_MS);
    const attemptAt = Date.now();
    trace(`GET ${current}`);
    try {
      const response = await doFetch(current, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: { Accept: "text/html,application/xhtml+xml", "User-Agent": "VoceroCRM/1.6.0" },
      });
      const elapsed = `${Date.now() - attemptAt} ms`;
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        trace(`→ ${response.status} → ${location ?? "(sin location)"} · ${elapsed}`);
        if (!location) return { ok: false, code: "bad_url" };
        const next = safeUrl(new URL(location, current).toString());
        if (!next || !isAllowedUrl(next.toString(), allowedUrls)) {
          return { ok: false, code: "not_allowed" };
        }
        current = next;
        continue;
      }
      if (response.status === 404) {
        trace(`→ 404 · ${elapsed}`);
        return { ok: false, code: "not_found" };
      }
      if (!response.ok) {
        const snippet = await readErrorSnippet(response).catch(() => "");
        trace(`→ ${response.status} · ${elapsed}`);
        return {
          ok: false,
          code: "unreachable",
          detail: `HTTP ${response.status}${snippet ? ` — ${snippet}` : ""}`,
        };
      }
      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!contentType.startsWith("text/html") && !contentType.startsWith("application/xhtml+xml")) {
        trace(`→ ${response.status} ${contentType || "(sin content-type)"} · ${elapsed}`);
        return { ok: false, code: "not_html" };
      }
      const declared = Number(response.headers.get("content-length") || 0);
      if (Number.isFinite(declared) && declared > MAX_WEB_BYTES) {
        trace(`→ ${response.status} · content-length ${declared} B > ${MAX_WEB_BYTES} B`);
        return { ok: false, code: "too_large" };
      }
      const bytes = await readBoundedBody(response, MAX_WEB_BYTES);
      const bodyElapsed = `${Date.now() - attemptAt} ms`;
      if (bytes === null) {
        trace(`→ ${response.status} · cuerpo mayor que ${MAX_WEB_BYTES} B · ${bodyElapsed}`);
        return { ok: false, code: "too_large" };
      }
      trace(`→ ${response.status} ${contentType} · ${bytes.byteLength} B · ${bodyElapsed}`);
      const decoded = decodeHtml(bytes, response.headers.get("content-type"));
      const page = htmlToText(decoded);
      trace(
        `ok · ${page.title ? `"${page.title}" · ` : ""}${page.text.length} caracteres · ${Date.now() - startedAt} ms`
      );
      return { ok: true, url: current.toString(), ...page };
    } catch (error) {
      if (controller.signal.aborted) {
        trace(`→ sin respuesta en ${WEB_TIMEOUT_MS} ms (timeout)`);
        return { ok: false, code: "timeout" };
      }
      trace(`→ ${describeError(error)} · ${Date.now() - attemptAt} ms`);
      return { ok: false, code: "unreachable", detail: describeError(error) };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, code: "bad_url" };
}

export type ModoBusquedaWeb = "directo" | "decodo";

/**
 * Qué implementación consulta la página. Por defecto la directa (la de
 * siempre); Decodo solo si se pide y hay clave. Un valor mal escrito cae a la
 * directa con aviso en el log: una bandera mal escrita no puede tumbar el CRM.
 */
export function modoBusquedaWeb(env: {
  BUSQUEDA_WEB?: string;
  DECODO_API_KEY?: string;
}): ModoBusquedaWeb {
  const pedido = (env.BUSQUEDA_WEB ?? "").trim().toLowerCase();
  if (!pedido || pedido === "directo") return "directo";
  if (pedido !== "decodo") {
    trace(
      `BUSQUEDA_WEB="${env.BUSQUEDA_WEB}" no reconocido (vale directo o decodo) · usando la búsqueda directa`
    );
    return "directo";
  }
  if (!env.DECODO_API_KEY?.trim()) {
    trace("BUSQUEDA_WEB=decodo sin DECODO_API_KEY · usando la búsqueda directa");
    return "directo";
  }
  return "decodo";
}

/**
 * Consulta una URL autorizada con la implementación que eligió el entorno.
 * Ambos caminos devuelven el mismo resultado y los mismos códigos de fallo,
 * así que el resto del agente —incluido el aviso al cliente— no cambia.
 */
export async function consultarWeb(
  url: string,
  allowedUrls: string[],
  options: {
    fetchImpl?: typeof fetch;
    test?: { resolve?: (host: string) => Promise<string[]> };
    env?: { BUSQUEDA_WEB?: string; DECODO_API_KEY?: string };
  } = {}
): Promise<PageResult> {
  const config = options.env ?? getEnv();
  const modo = modoBusquedaWeb(config);
  trace(`modo ${modo} · ${url}`);
  if (modo === "decodo") {
    return fetchWebPageDecodo(url, allowedUrls, {
      fetchImpl: options.fetchImpl,
      test: options.test,
      apiKey: config.DECODO_API_KEY,
    });
  }
  return fetchWebPage(url, allowedUrls, { fetchImpl: options.fetchImpl, test: options.test });
}

type DecodoResultado = {
  content?: unknown;
  status_code?: unknown;
  headers?: unknown;
};

/**
 * Descarga la página con Decodo (Web Data API) y aplica las mismas garantías
 * que el camino directo: URL exactamente de la lista, HTML acotado y texto
 * limitado. La conexión la hace Decodo desde su propia red, así que el SSRF
 * contra el CRM no existe aquí; igual validamos la URL antes de gastar cuota
 * y para no mandar hosts internos a un tercero.
 */
export async function fetchWebPageDecodo(
  requestedUrl: string,
  allowedUrls: string[],
  options: {
    fetchImpl?: typeof fetch;
    test?: { resolve?: (host: string) => Promise<string[]> };
    apiKey?: string;
  } = {}
): Promise<PageResult> {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) return { ok: false, code: "unreachable", detail: "falta DECODO_API_KEY" };
  const current = safeUrl(requestedUrl);
  if (!current || !isAllowedUrl(requestedUrl, allowedUrls)) {
    trace(`decodo · fuera de la lista: ${requestedUrl}`);
    return { ok: false, code: "not_allowed" };
  }
  const safety = await checkUrlSafety(current.toString(), options.test);
  if (safety) return { ok: false, code: safety };

  const doFetch = options.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DECODO_TIMEOUT_MS);
  const attemptAt = Date.now();
  trace(`POST ${DECODO_ENDPOINT} → ${current}`);
  try {
    const response = await doFetch(DECODO_ENDPOINT, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url: current.toString(), main_content: true }),
    });
    const elapsed = `${Date.now() - attemptAt} ms`;
    if (!response.ok) {
      const snippet = await readErrorSnippet(response).catch(() => "");
      const hint = response.status === 401 ? " · revisa DECODO_API_KEY" : "";
      trace(`decodo → HTTP ${response.status}${hint} · ${elapsed}`);
      return {
        ok: false,
        code: "unreachable",
        detail: `Decodo HTTP ${response.status}${snippet ? ` — ${snippet}` : ""}${hint}`,
      };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      trace(`decodo → respuesta sin JSON · ${elapsed}`);
      return { ok: false, code: "unreachable", detail: "Decodo devolvió una respuesta ilegible" };
    }
    const resultados = (payload as { results?: unknown }).results;
    const primero = (Array.isArray(resultados) ? resultados[0] : undefined) as
      | DecodoResultado
      | undefined;
    if (!primero) {
      trace(`decodo → sin resultados · ${elapsed}`);
      return { ok: false, code: "unreachable", detail: "Decodo no devolvió resultados" };
    }
    const estado = typeof primero.status_code === "number" ? primero.status_code : 0;
    if (estado === 404) {
      trace(`decodo → la página respondió 404 · ${elapsed}`);
      return { ok: false, code: "not_found" };
    }
    if (estado >= 400) {
      trace(`decodo → la página respondió ${estado} · ${elapsed}`);
      return { ok: false, code: "unreachable", detail: `La página respondió HTTP ${estado}` };
    }
    const headers = (primero.headers ?? {}) as Record<string, unknown>;
    const contentType = String(headers["content-type"] ?? headers["Content-Type"] ?? "").toLowerCase();
    if (contentType && !contentType.startsWith("text/html") && !contentType.startsWith("application/xhtml+xml")) {
      trace(`decodo → ${contentType} · ${elapsed}`);
      return { ok: false, code: "not_html" };
    }
    const contenido = typeof primero.content === "string" ? primero.content : "";
    if (!contenido) {
      trace(`decodo → página vacía · ${elapsed}`);
      return { ok: false, code: "unreachable", detail: "Decodo devolvió la página vacía" };
    }
    if (Buffer.byteLength(contenido, "utf8") > MAX_WEB_BYTES) {
      trace(`decodo → cuerpo mayor que ${MAX_WEB_BYTES} B · ${elapsed}`);
      return { ok: false, code: "too_large" };
    }
    const page = htmlToText(contenido);
    trace(
      `decodo ok · ${page.title ? `"${page.title}" · ` : ""}${page.text.length} caracteres · ${Date.now() - startedAt} ms`
    );
    return { ok: true, url: current.toString(), ...page };
  } catch (error) {
    if (controller.signal.aborted) {
      trace(`decodo → sin respuesta en ${DECODO_TIMEOUT_MS} ms (timeout)`);
      return { ok: false, code: "timeout" };
    }
    trace(`decodo → ${describeError(error)} · ${Date.now() - attemptAt} ms`);
    return { ok: false, code: "unreachable", detail: describeError(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** Causa real de un fallo de red, para que el log no diga solo `unreachable`. */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error).slice(0, 200);
  const cause = error.cause as { code?: unknown } | undefined;
  const code = typeof cause?.code === "string" ? ` (${cause.code})` : "";
  return `${error.name}: ${error.message}${code}`.slice(0, 200);
}

/**
 * Traduce el código de fallo a una frase que el modelo pueda explicarle al
 * cliente. El detalle técnico (`HTTP 403 — Access restricted…`, `ENOTFOUND`)
 * se queda en el log y no llega ni al modelo ni al cliente.
 */
export const FALLO_MOTIVO: Record<WebPageError, string> = {
  unreachable: "el sitio denegó el acceso o no respondió",
  timeout: "la página tardó demasiado en responder",
  not_found: "la página ya no existe",
  not_allowed: "la fuente no está autorizada",
  blocked_address: "la dirección no es segura para consultar",
  too_large: "la página es demasiado grande para leerla",
  not_html: "la dirección no es una página web",
  bad_url: "la dirección no es válida",
};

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
  // Un corte de red al leer se propaga al llamador: se reporta como red
  // (con su causa), no como «cuerpo demasiado grande».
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
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
}

/** Lee un fragmento del cuerpo de un error para que el log diga el motivo. */
async function readErrorSnippet(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < 2048) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      total += value.byteLength;
    }
    await reader.cancel().catch(() => undefined);
  } catch {
    return "";
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
    .toString("utf8")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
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
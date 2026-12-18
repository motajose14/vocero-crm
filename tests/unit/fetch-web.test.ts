import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkUrlSafety,
  DECODO_ENDPOINT,
  DECODO_TIMEOUT_MS,
  extractAllowedUrls,
  fetchWebPage,
  htmlToText,
  isAllowedUrl,
  isPrivateAddress,
  MAX_WEB_BYTES,
  MAX_WEB_TEXT_CHARS,
  modoBusquedaWeb,
  consultarWeb,
  WEB_TIMEOUT_MS,
} from "@/server/ai/fetch-web";
import { agentActionSchema } from "@/server/ai/actions";

// El módulo traza cada paso al log del servidor; aquí lo capturamos para que
// la suite no se llene de ruido y para poder assertear la traza.
let trazas: string[] = [];
beforeEach(() => {
  trazas = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    trazas.push(args.join(" "));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** El módulo de consulta web no puede abrir una dirección que no estaba configurada. */
describe("allowlist de páginas", () => {
  it("extrae URLs de la KB y del comportamiento, sin duplicados", () => {
    expect(
      extractAllowedUrls(
        "Consulta https://aliss.cr/reglamentos y https://aliss.cr/reglamentos",
        null,
        "También sirve http://aliss.cr/reglamentos."
      )
    ).toEqual(["https://aliss.cr/reglamentos", "http://aliss.cr/reglamentos"]);
  });

  it("ignora otras rutas, hosts y esquemas, y no permite URLs del cliente", () => {
    const allowed = ["https://aliss.cr/reglamentos"];
    expect(isAllowedUrl("https://aliss.cr/reglamentos", allowed)).toBe(true);
    expect(isAllowedUrl("https://aliss.cr/otra", allowed)).toBe(false);
    expect(isAllowedUrl("https://evil.cr/reglamentos", allowed)).toBe(false);
    expect(isAllowedUrl("https://aliss.cr/reglamentos/../admin", allowed)).toBe(false);
    expect(isAllowedUrl("ftp://aliss.cr/reglamentos", allowed)).toBe(false);
    expect(isAllowedUrl("https://aliss.cr/reglamentos", [])).toBe(false);
  });
});

describe("direcciones privadas", () => {
  it("bloquea loopback, privadas, link-local y multicast", () => {
    for (const address of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1"]) {
      expect(isPrivateAddress(address)).toBe(true);
    }
    expect(isPrivateAddress("93.184.216.34")).toBe(false);
    expect(isPrivateAddress("2606:4700:4700::1111")).toBe(false);
  });

  it("bloquea hostnames que resuelven a una dirección privada", async () => {
    expect(await checkUrlSafety("https://interno.test", { resolve: async () => ["127.0.0.1"] })).toBe("blocked_address");
    expect(await checkUrlSafety("https://publico.test", { resolve: async () => ["93.184.216.34"] })).toBeNull();
    expect(await checkUrlSafety("https://localhost", { resolve: async () => ["93.184.216.34"] })).toBe("blocked_address");
  });
});

describe("descarga acotada", () => {
  const html = `<html><head><title>Promociones</title><style>.x{}</style></head><body><nav>Menú</nav><h1>Promos de diciembre</h1><p>20% de descuento.</p></body></html>`;
  const fetchImpl = (response: Response) => (async () => response) as unknown as typeof fetch;

  it("lee texto HTML y extrae título y contenido visible", async () => {
    const result = await fetchWebPage(
      "https://aliss.cr/reglamentos",
      ["https://aliss.cr/reglamentos"],
      { fetchImpl: fetchImpl(new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })) }
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.title).toBe("Promociones");
      expect(result.text).toContain("Promos de diciembre");
      expect(result.text).toContain("20% de descuento.");
      expect(result.text).not.toContain("Menú");
      expect(result.text).not.toContain(".x{}");
    }
  });

  it("rechaza un tipo distinto de HTML y una URL no autorizada", async () => {
    const notHtml = await fetchWebPage(
      "https://aliss.cr/reglamentos",
      ["https://aliss.cr/reglamentos"],
      { fetchImpl: fetchImpl(new Response("{}", { headers: { "content-type": "application/json" } })) }
    );
    expect(notHtml).toEqual({ ok: false, code: "not_html" });

    const notAllowed = await fetchWebPage(
      "https://aliss.cr/otra",
      ["https://aliss.cr/reglamentos"],
      { fetchImpl: fetchImpl(new Response(html, { headers: { "content-type": "text/html" } })) }
    );
    expect(notAllowed).toEqual({ ok: false, code: "not_allowed" });
  });

  it("corta un cuerpo mayor que el límite", async () => {
    const oversized = await fetchWebPage(
      "https://aliss.cr/reglamentos",
      ["https://aliss.cr/reglamentos"],
      { fetchImpl: fetchImpl(new Response(Buffer.alloc(MAX_WEB_BYTES + 1), { headers: { "content-type": "text/html" } })) }
    );
    expect(oversized).toEqual({ ok: false, code: "too_large" });
  });

  it("no sigue una redirección fuera de la allowlist", async () => {
    const redirect = await fetchWebPage(
      "https://aliss.cr/reglamentos",
      ["https://aliss.cr/reglamentos"],
      {
        fetchImpl: fetchImpl(
          new Response(null, { status: 302, headers: { location: "https://evil.cr/robar" } })
        ),
      }
    );
    expect(redirect).toEqual({ ok: false, code: "not_allowed" });
  });

  it("reporta el estado HTTP real cuando el sitio responde con error", async () => {
    const forbidden = await fetchWebPage(
      "https://aliss.cr/reglamentos",
      ["https://aliss.cr/reglamentos"],
      { fetchImpl: fetchImpl(new Response("denegado", { status: 403, headers: { "content-type": "text/html" } })) }
    );
    expect(forbidden).toEqual({ ok: false, code: "unreachable", detail: "HTTP 403 — denegado" });

    const serverError = await fetchWebPage(
      "https://aliss.cr/reglamentos",
      ["https://aliss.cr/reglamentos"],
      { fetchImpl: fetchImpl(new Response("caído", { status: 503, headers: { "content-type": "text/html" } })) }
    );
    expect(serverError).toEqual({ ok: false, code: "unreachable", detail: "HTTP 503 — caído" });
  });

  it("lee el motivo del error HTTP para que el log no diga solo 403", async () => {
    const result = await fetchWebPage(
      "https://aliss.cr/reglamentos",
      ["https://aliss.cr/reglamentos"],
      {
        fetchImpl: fetchImpl(
          new Response("<html><body><h1>Forbidden</h1><p>Access restricted in your region.</p></body></html>", {
            status: 403,
            headers: { "content-type": "text/html" },
          })
        ),
      }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unreachable");
      expect(result.detail).toContain("HTTP 403");
      expect(result.detail).toContain("Access restricted in your region.");
    }
  });

  it("reporta la causa del fallo de red en vez de un unreachable mudo", async () => {
    const failure = new TypeError("fetch failed");
    failure.cause = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const netError = await fetchWebPage(
      "https://aliss.cr/reglamentos",
      ["https://aliss.cr/reglamentos"],
      { fetchImpl: (async () => { throw failure; }) as unknown as typeof fetch }
    );
    expect(netError.ok).toBe(false);
    if (!netError.ok) {
      expect(netError.code).toBe("unreachable");
      expect(netError.detail).toContain("ECONNREFUSED");
    }
  });

  it("distingue un corte al leer el cuerpo de un cuerpo demasiado grande", async () => {
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("connection reset"));
      },
    });
    const cut = await fetchWebPage(
      "https://aliss.cr/reglamentos",
      ["https://aliss.cr/reglamentos"],
      { fetchImpl: fetchImpl(new Response(broken, { headers: { "content-type": "text/html" } })) }
    );
    expect(cut.ok).toBe(false);
    if (!cut.ok) {
      expect(cut.code).toBe("unreachable");
      expect(cut.detail).toContain("connection reset");
    }
  });

  it("traza cada paso de la descarga para poder diagnosticarla en el servidor", async () => {
    await fetchWebPage(
      "https://aliss.cr/reglamentos",
      ["https://aliss.cr/reglamentos"],
      {
        fetchImpl: fetchImpl(new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })),
        test: { resolve: async () => ["93.184.216.34"] },
      }
    );
    const bitacora = trazas.join("\n");
    expect(bitacora).toContain("DNS aliss.cr → 93.184.216.34");
    expect(bitacora).toContain("GET https://aliss.cr/reglamentos");
    expect(bitacora).toContain("→ 200 text/html");
    expect(bitacora).toContain("caracteres");
  });
});

describe("acción de consulta", () => {
  it("exige URL y pregunta, y degrada a none sin una fuente", () => {
    expect(agentActionSchema(false).safeParse({ action: "fetch_url", url: "https://aliss.cr/reglamentos", question: "¿qué promos hay?" }).success).toBe(true);
    expect(agentActionSchema(false).safeParse({ action: "fetch_url", url: "https://aliss.cr/reglamentos" }).success).toBe(false);
  });

  it("elimina scripts, estilos, navegación y elementos ocultos", () => {
    const { text } = htmlToText(
      "<html><style>x</style><script>y</script><nav>Ir arriba</nav><h1>Ofertas</h1><ul><li>Primera</li><li>Segunda</li></ul></html>"
    );
    expect(text).toContain("Ofertas");
    expect(text).toContain("- Primera");
    expect(text).not.toMatch(/Ir arriba|<script|style/);
  });
});

describe("límites de descarga (S4, S6)", () => {
  it("limita el texto extraído a 40.000 caracteres", () => {
    const grande = `<html><body><p>${"palabra ".repeat(10_000)}</p></body></html>`;
    const { text } = htmlToText(grande);
    expect(MAX_WEB_TEXT_CHARS).toBe(40_000);
    expect(text.length).toBeLessThanOrEqual(MAX_WEB_TEXT_CHARS);
  });

  it("espera 10 s y corta la descarga con timeout", { timeout: 30_000 }, async () => {
    expect(WEB_TIMEOUT_MS).toBe(10_000);
    const lenta = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_res, rechazar) => {
        const reloj = setTimeout(() => rechazar(new Error("nunca")), 60_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(reloj);
          rechazar(Object.assign(new Error("abortado"), { name: "AbortError" }));
        });
      })) as unknown as typeof fetch;

    const inicio = Date.now();
    const resultado = await fetchWebPage(
      "https://aliss.cr/reglamentos",
      ["https://aliss.cr/reglamentos"],
      { fetchImpl: lenta }
    );

    expect(resultado).toEqual({ ok: false, code: "timeout" });
    expect(Date.now() - inicio).toBeGreaterThanOrEqual(WEB_TIMEOUT_MS - 500);
  });
});

/**
 * Dos implementaciones de la misma consulta: la directa (el CRM descarga la
 * página) y la de Decodo (la descarga Decodo y el CRM recibe el HTML). El
 * entorno elige; por defecto, la directa. Ambas devuelven el mismo resultado y
 * los mismos códigos de fallo, así que el resto del agente —incluido el aviso
 * al cliente— no cambia.
 */
describe("modo de búsqueda web (directo o Decodo)", () => {
  const decodo = { BUSQUEDA_WEB: "decodo", DECODO_API_KEY: "clave-secreta" };
  const html = `<html><head><title>Reglamento</title></head><body><h1>Reglamento</h1><p>50% de descuento en navidad.</p></body></html>`;

  /** fetch falso que responde con el payload dado y anota las llamadas. */
  function decodoFetch(payload: unknown, status = 200) {
    const llamadas: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      llamadas.push({ url: String(url), init });
      return new Response(typeof payload === "string" ? payload : JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    return { llamadas, fetchImpl };
  }

  /** El resultado feliz que devuelve Decodo para una página HTML. */
  const okDecodo = (contenido = html, contentType = "text/html; charset=UTF-8") => ({
    results: [{ status_code: 200, headers: { "content-type": contentType }, content: contenido }],
  });

  it("por defecto usa la búsqueda directa", () => {
    expect(modoBusquedaWeb({})).toBe("directo");
    expect(modoBusquedaWeb({ BUSQUEDA_WEB: "" })).toBe("directo");
    expect(modoBusquedaWeb({ BUSQUEDA_WEB: "directo" })).toBe("directo");
  });

  it("usa Decodo solo si se pide y hay clave; lo demás cae a la directa", () => {
    expect(modoBusquedaWeb(decodo)).toBe("decodo");
    expect(modoBusquedaWeb({ BUSQUEDA_WEB: "DECODO", DECODO_API_KEY: "k" })).toBe("decodo");
    // Una bandera mal escrita o una clave ausente no pueden tumbar el CRM:
    // se avisa en el log y se sigue con la búsqueda directa.
    expect(modoBusquedaWeb({ BUSQUEDA_WEB: "decodo" })).toBe("directo");
    expect(modoBusquedaWeb({ BUSQUEDA_WEB: "decodo", DECODO_API_KEY: "   " })).toBe("directo");
    expect(modoBusquedaWeb({ BUSQUEDA_WEB: "proxy" })).toBe("directo");
    expect(trazas.join("\n")).toContain("BUSQUEDA_WEB");
  });

  it("con BUSQUEDA_WEB=decodo descarga por Decodo con la misma allowlist", async () => {
    const { llamadas, fetchImpl } = decodoFetch(okDecodo());
    const result = await consultarWeb("https://aliss.cr/reglamentos", ["https://aliss.cr/reglamentos"], {
      fetchImpl,
      test: { resolve: async () => ["93.184.216.34"] },
      env: decodo,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.title).toBe("Reglamento");
      expect(result.text).toContain("50% de descuento en navidad.");
    }
    expect(llamadas).toHaveLength(1);
    expect(llamadas[0]?.url).toBe(DECODO_ENDPOINT);
    expect(llamadas[0]?.init?.method).toBe("POST");
    expect((llamadas[0]?.init?.headers as Record<string, string>).Authorization).toBe("Bearer clave-secreta");
    expect(JSON.parse(String(llamadas[0]?.init?.body))).toEqual({
      url: "https://aliss.cr/reglamentos",
      main_content: true,
    });
    expect(trazas.join("\n")).toContain("modo decodo");
    expect(trazas.join("\n")).toContain("decodo ok");
  });

  it("con la búsqueda directa no toca Decodo", async () => {
    const llamadas: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      llamadas.push(String(url));
      return new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }) as unknown as typeof fetch;

    const result = await consultarWeb("https://aliss.cr/reglamentos", ["https://aliss.cr/reglamentos"], {
      fetchImpl,
      test: { resolve: async () => ["93.184.216.34"] },
      env: { BUSQUEDA_WEB: "directo" },
    });

    expect(result.ok).toBe(true);
    expect(llamadas).toEqual(["https://aliss.cr/reglamentos"]);
    expect(trazas.join("\n")).toContain("modo directo");
  });

  it("no gasta cuota en Decodo con una URL fuera de la lista", async () => {
    const { llamadas, fetchImpl } = decodoFetch(okDecodo());
    const result = await consultarWeb("https://aliss.cr/otra", ["https://aliss.cr/reglamentos"], {
      fetchImpl,
      test: { resolve: async () => ["93.184.216.34"] },
      env: decodo,
    });

    expect(result).toEqual({ ok: false, code: "not_allowed" });
    expect(llamadas).toHaveLength(0);
  });

  it("mapea los fallos de Decodo a los mismos códigos de siempre", async () => {
    const opciones = (fetchImpl: typeof fetch) => ({
      fetchImpl,
      test: { resolve: async () => ["93.184.216.34"] },
      env: decodo,
    });
    const url = "https://aliss.cr/reglamentos";
    const allowlist = [url];

    // La API rechaza la clave: el detalle dice qué revisar (solo el log).
    const sinClave = decodoFetch("{} status", 401);
    const rechazada = await consultarWeb(url, allowlist, opciones(sinClave.fetchImpl));
    expect(rechazada.ok).toBe(false);
    if (!rechazada.ok) {
      expect(rechazada.code).toBe("unreachable");
      expect(rechazada.detail).toContain("401");
    }

    // La página está caída o no existe: mismo código que el camino directo.
    const noExiste = decodoFetch({ results: [{ status_code: 404, content: "" }] });
    expect(await consultarWeb(url, allowlist, opciones(noExiste.fetchImpl))).toEqual({
      ok: false,
      code: "not_found",
    });

    const caida = decodoFetch({ results: [{ status_code: 503, content: "" }] });
    const resultadoCaido = await consultarWeb(url, allowlist, opciones(caida.fetchImpl));
    expect(resultadoCaido.ok).toBe(false);
    if (!resultadoCaido.ok) {
      expect(resultadoCaido.code).toBe("unreachable");
      expect(resultadoCaido.detail).toContain("503");
    }

    // La página no es HTML: no se la damos al modelo.
    const json = decodoFetch(okDecodo("{}", "application/json"));
    expect(await consultarWeb(url, allowlist, opciones(json.fetchImpl))).toEqual({
      ok: false,
      code: "not_html",
    });

    // Cuerpo mayor que el límite de siempre.
    const gigante = decodoFetch(okDecodo("x".repeat(MAX_WEB_BYTES + 1)));
    expect(await consultarWeb(url, allowlist, opciones(gigante.fetchImpl))).toEqual({
      ok: false,
      code: "too_large",
    });
  });

  it("espera 60 s por Decodo y corta con timeout", async () => {
    expect(DECODO_TIMEOUT_MS).toBe(60_000);
    vi.useFakeTimers();
    try {
      const lenta = ((_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_res, rechazar) => {
          init?.signal?.addEventListener("abort", () => {
            rechazar(Object.assign(new Error("abortado"), { name: "AbortError" }));
          });
        })) as unknown as typeof fetch;

      const promesa = consultarWeb("https://aliss.cr/reglamentos", ["https://aliss.cr/reglamentos"], {
        fetchImpl: lenta,
        test: { resolve: async () => ["93.184.216.34"] },
        env: decodo,
      });
      await vi.advanceTimersByTimeAsync(DECODO_TIMEOUT_MS + 100);
      expect(await promesa).toEqual({ ok: false, code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});
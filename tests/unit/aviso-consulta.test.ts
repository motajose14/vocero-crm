import { beforeEach, describe, expect, it, vi } from "vitest";

// El aviso depende del proveedor; aquí lo sustituimos para fijar el contrato.
vi.mock("@/lib/ai", () => ({ chatJson: vi.fn() }));

import { chatJson, type ChatMessage } from "@/lib/ai";
import { AVISO_CONSULTA_FALLIDA, avisarConsultaFallida } from "@/server/ai/aviso-consulta";

const chatJsonMock = vi.mocked(chatJson);

const mensajes: ChatMessage[] = [
  { role: "user", content: "¿qué dice el reglamento sobre devoluciones?" },
  { role: "system", content: "CONTESTA CON EL JSON DE LA ACCIÓN" },
];

const contexto = { organizationId: "org_1", agenda: false };

describe("avisarConsultaFallida", () => {
  beforeEach(() => chatJsonMock.mockReset());

  it("usa el aviso que redacta el modelo", async () => {
    chatJsonMock.mockResolvedValue({ ok: true, raw: "{}", data: { action: "reply", text: "Ahora mismo no" } });

    const result = await avisarConsultaFallida("el sitio denegó el acceso", mensajes, contexto);

    expect(result).toEqual({ action: "reply", text: "Ahora mismo no" });
  });

  it("usa el texto del sistema cuando el proveedor falla", async () => {
    chatJsonMock.mockResolvedValue({ ok: false, error: "not_configured", detail: "sin token" });

    const result = await avisarConsultaFallida("la página tardó demasiado", mensajes, contexto);

    expect(result).toEqual({ action: "reply", text: AVISO_CONSULTA_FALLIDA });
  });

  it("usa el texto del sistema cuando el modelo no contesta con una respuesta", async () => {
    chatJsonMock.mockResolvedValue({ ok: true, raw: "{}", data: { action: "none" } });

    const result = await avisarConsultaFallida("la página ya no existe", mensajes, contexto);

    expect(result).toEqual({ action: "reply", text: AVISO_CONSULTA_FALLIDA });
  });

  it("le pasa el motivo traducido y jamás el detalle técnico", async () => {
    chatJsonMock.mockResolvedValue({ ok: true, raw: "{}", data: { action: "reply", text: "ok" } });

    await avisarConsultaFallida("el sitio denegó el acceso", mensajes, contexto);

    const prompt = JSON.stringify(chatJsonMock.mock.calls[0]?.[1] ?? []);
    expect(prompt).toContain("el sitio denegó el acceso");
    expect(prompt).not.toContain("HTTP 403");
    expect(prompt).not.toContain("ENOTFOUND");
  });

  it("siempre devuelve una respuesta, nunca el turno mudo", async () => {
    for (const respuesta of [
      { ok: false as const, error: "provider_error" as const, detail: "x" },
      { ok: true as const, data: { action: "none" as const } },
      { ok: true as const, data: { action: "fetch_url" as const, url: "https://x", question: "q" } },
    ]) {
      chatJsonMock.mockResolvedValue(respuesta as never);
      const result = await avisarConsultaFallida("motivo", mensajes, contexto);
      expect(result.action).toBe("reply");
    }
  });
});

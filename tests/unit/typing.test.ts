import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * El agente incluido avisa a WhatsApp de que está escribiendo mientras piensa
 * la respuesta, para que el chat del cliente no se quede mudo.
 *
 * El indicador es best-effort por contrato: si Meta falla, el turno sigue
 * igual — el cliente se entera de todos modos cuando llegue la respuesta.
 * Jamás se envía en una conversación de prueba (sandbox) ni a otro canal.
 *
 * El body es el que exige la API (message_id obligatorio), el mismo que usa
 * `POST /api/bot/typing`.
 */

const { graphRequest, getCredentialsByOrg } = vi.hoisted(() => ({
  graphRequest: vi.fn(),
  getCredentialsByOrg: vi.fn(),
}));

vi.mock("@/lib/meta/client", () => ({ graphRequest }));
vi.mock("@/server/whatsapp/credentials", () => ({ getCredentialsByOrg }));

import { sendTypingIndicator } from "@/server/inbox/typing";

const CREDENCIALES = { phoneNumberId: "1234567890", token: "tok_abc" };
const WAMID = "wamid.HBgLMTY1MDM4Nzk0";

const whatsapp = {
  channel: "whatsapp",
  isTest: false,
  handoffAt: null as Date | null,
};

const ARGS = {
  organizationId: "org_1",
  conversation: whatsapp,
  inboundWaMessageId: WAMID,
};

beforeEach(() => {
  graphRequest.mockReset();
  getCredentialsByOrg.mockReset();
  getCredentialsByOrg.mockResolvedValue(CREDENCIALES);
  graphRequest.mockResolvedValue({ success: true });
});

describe("indicador de escritura del agente", () => {
  it("envía el indicador al teléfono de la organización con el wamid del entrante", async () => {
    const r = await sendTypingIndicator(ARGS);

    expect(r).toEqual({ enviado: true, motivo: "enviado" });
    expect(graphRequest).toHaveBeenCalledTimes(1);
    expect(graphRequest).toHaveBeenCalledWith("1234567890/messages", {
      method: "POST",
      token: "tok_abc",
      body: {
        messaging_product: "whatsapp",
        status: "read",
        message_id: WAMID,
        typing_indicator: { type: "text" },
      },
    });
  });

  it("una conversación de prueba jamás toca la API real", async () => {
    const r = await sendTypingIndicator({
      ...ARGS,
      conversation: { ...whatsapp, isTest: true },
    });

    expect(r).toEqual({ enviado: false, motivo: "sandbox" });
    expect(graphRequest).not.toHaveBeenCalled();
  });

  it("solo WhatsApp: otros canales no tienen este indicador", async () => {
    const r = await sendTypingIndicator({
      ...ARGS,
      conversation: { ...whatsapp, channel: "instagram" },
    });

    expect(r).toEqual({ enviado: false, motivo: "no_whatsapp" });
    expect(graphRequest).not.toHaveBeenCalled();
  });

  it("con la conversación en manos de una persona no se pinta escribiendo", async () => {
    const r = await sendTypingIndicator({
      ...ARGS,
      conversation: { ...whatsapp, handoffAt: new Date() },
    });

    expect(r).toEqual({ enviado: false, motivo: "handoff" });
    expect(graphRequest).not.toHaveBeenCalled();
  });

  it("sin wamid del entrante no hay nada que marcar: Meta lo exige", async () => {
    const r = await sendTypingIndicator({ ...ARGS, inboundWaMessageId: null });

    expect(r).toEqual({ enviado: false, motivo: "no_inbound" });
    expect(graphRequest).not.toHaveBeenCalled();
  });

  it("sin credenciales no hay a quién avisar", async () => {
    getCredentialsByOrg.mockResolvedValue(null);

    const r = await sendTypingIndicator(ARGS);

    expect(r).toEqual({ enviado: false, motivo: "no_credentials" });
    expect(graphRequest).not.toHaveBeenCalled();
  });

  it("un fallo de Meta no tumba el turno", async () => {
    graphRequest.mockRejectedValue(new Error("boom"));

    const r = await sendTypingIndicator(ARGS);

    expect(r).toEqual({ enviado: false, motivo: "meta_error" });
  });

  it("lee las credenciales de la organización que responde", async () => {
    await sendTypingIndicator({ ...ARGS, organizationId: "org_9" });

    expect(getCredentialsByOrg).toHaveBeenCalledWith("org_9");
  });

  it("el indicador nunca viaja sin su par de lectura", async () => {
    await sendTypingIndicator(ARGS);

    const opts = graphRequest.mock.calls[0]?.[1] as {
      body: Record<string, unknown>;
    };
    expect(opts.body.status).toBe("read");
    expect(opts.body.message_id).toBe(WAMID);
    expect(opts.body.typing_indicator).toEqual({ type: "text" });
  });
});

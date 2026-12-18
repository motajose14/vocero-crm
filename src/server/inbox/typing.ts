import { graphRequest } from "@/lib/meta/client";
import { getCredentialsByOrg } from "@/server/whatsapp/credentials";

/** Por qué no se envió el indicador (o que sí). Va al log, nunca al cliente. */
export type TypingMotivo =
  | "enviado"
  | "sandbox" // conversación de prueba: jamás la API real
  | "no_whatsapp" // el indicador es de WhatsApp Cloud API
  | "handoff" // la conversación está con una persona
  | "no_credentials"
  | "no_inbound" // sin wamid no hay mensaje que marcar como leído
  | "meta_error";

export type TypingResultado = {
  enviado: boolean;
  motivo: TypingMotivo;
};

/**
 * Indicador «escribiendo…» mientras el agente piensa la respuesta.
 * POST {phone}/messages {messaging_product, status:"read", message_id, typing_indicator}
 *
 * La API de WhatsApp Cloud API exige `message_id` (el wamid del entrante) y en
 * la práctica el indicador viaja junto con `status:"read"`: son una sola
 * operación, la misma que usa `POST /api/bot/typing`. Documentación oficial:
 * developers.facebook.com/documentation/business-messaging/whatsapp/typing-indicators
 * («mark the message as read and display a typing indicator»).
 *
 * Best-effort: si Meta falla el turno sigue igual — el cliente se entera
 * cuando llega la respuesta. Dura hasta 25 s o hasta que se responde.
 */
export async function sendTypingIndicator(args: {
  organizationId: string;
  conversation: { channel: string; isTest: boolean; handoffAt: Date | null };
  /** wamid del último mensaje entrante (`message.waMessageId`). */
  inboundWaMessageId: string | null;
}): Promise<TypingResultado> {
  const { organizationId, conversation, inboundWaMessageId } = args;

  if (conversation.isTest) return { enviado: false, motivo: "sandbox" };
  if (conversation.channel !== "whatsapp")
    return { enviado: false, motivo: "no_whatsapp" };
  if (conversation.handoffAt) return { enviado: false, motivo: "handoff" };
  if (!inboundWaMessageId) return { enviado: false, motivo: "no_inbound" };

  try {
    const creds = await getCredentialsByOrg(organizationId);
    if (!creds) return { enviado: false, motivo: "no_credentials" };

    await graphRequest(`${creds.phoneNumberId}/messages`, {
      method: "POST",
      token: creds.token,
      body: {
        messaging_product: "whatsapp",
        status: "read",
        message_id: inboundWaMessageId,
        typing_indicator: { type: "text" },
      },
    });
    console.log("[typing] indicador de escritura enviado");
    return { enviado: true, motivo: "enviado" };
  } catch (err) {
    console.warn(
      `[typing] no se pudo avisar que está escribiendo: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return { enviado: false, motivo: "meta_error" };
  }
}

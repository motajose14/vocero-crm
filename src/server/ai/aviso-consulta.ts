/**
 * Aviso al cliente cuando una consulta web no puede entregar contenido.
 *
 * S7 revisado (decisión del dueño, 11/12/2026): el cliente nunca se queda sin
 * respuesta. El modelo redacta el aviso con el contexto de la conversación; si
 * el proveedor falla o el modelo devuelve otra cosa, el sistema lo dice con un
 * texto fijo. En ningún caso se inventa el contenido que no se pudo leer.
 */
import { chatJson, type ChatMessage } from "@/lib/ai";
import { agentActionSchema, type AgentActionType } from "@/server/ai/actions";

/** Texto del sistema para cuando el modelo no puede redactar el aviso. */
export const AVISO_CONSULTA_FALLIDA =
  "No pude consultar esa fuente ahora mismo. ¿En qué más te puedo ayudar?";

/**
 * Pide al modelo que avise al cliente de una consulta que no se pudo completar.
 *
 * `motivo` llega ya traducido (`FALLO_MOTIVO`), nunca el detalle técnico. El
 * detalle (`HTTP 403 — …`, `ENOTFOUND`) se queda en el log del servidor.
 * `messages` debe terminar con `TURN_FORMAT_REMINDER`, que es lo que `runAgentTurn`
 * ya construye.
 *
 * Devuelve siempre una `reply`: es el invariante que cierra el turno mudo.
 */
export async function avisarConsultaFallida(
  motivo: string,
  messages: ChatMessage[],
  contexto: { organizationId: string; agenda: boolean }
): Promise<AgentActionType> {
  const aviso = await chatJson(
    agentActionSchema(contexto.agenda),
    [
      ...messages,
      {
        role: "system",
        content:
          `La consulta web no se pudo completar: ${motivo}. No dispones de ese contenido. ` +
          "Dilo con naturalidad al cliente, sin inventar datos ni prometer que lo volverás a " +
          "intentar. Si con lo que sabes puedes contestar su pregunta, contesta y deja claro " +
          "que no viene de esa página.",
      },
    ],
    { organizationId: contexto.organizationId }
  );
  // Garantía: aunque falle el proveedor o el modelo devuelva otra acción, el
  // cliente recibe una respuesta.
  if (aviso.ok && aviso.data.action === "reply") return aviso.data;
  return { action: "reply", text: AVISO_CONSULTA_FALLIDA };
}

# 031 — El agente muestra «escribiendo…» mientras piensa

**Feature Branch**: `deploy/1.6.0`

**Created**: 2026-12-18

**Status**: **Escrito después de implementar.** Es documentación del diseño
que se tomó al programarlo, no un diseño previo; las decisiones de abajo
nacen del código que ya está en verde, no al revés.

**Input**: pregunta del dueño en la sesión del deploy de la 1.6.0 — «podemos
hacer que mientras la ia esta respondiendo un mensaje, en whastapp ese chat
diga escribiendo?».

**Carril**: ligero (Principio VI). No toca el modelo de datos (sin migración)
ni ningún contrato publicado: `/api/bot/typing` queda byte a byte como está,
y el contrato `specs/001-vocero-core/contracts/ai.md` no cambia. Agrega un
módulo nuevo (`src/server/inbox/typing.ts`), dos llamadas en
`src/server/ai/pipeline.ts` y sus pruebas.

## Problema

Cuando el agente incluido responde, el chat del cliente en WhatsApp no muestra
nada durante los segundos que tarda el modelo (y más con una consulta web de
por medio). El cliente escribe y ve silencio: parece que nadie contesta.

El mecanismo ya existía en el repo, pero solo lo usaba el cerebro externo:
`POST /api/bot/typing` (documentado en `AGENTS.md`, sección `/api/bot/*`).
El agente incluido nunca lo llamaba.

## Decisiones

**1. Dónde se engancha.** En `runAgentTurn`, después de *todos* los guards y
justo antes del primer `chatJson`. Si se engancha antes (al entrar al turno),
el indicador queda colgado cuando el turno termina en handoff por ventana
cerrada o por frase de despedida: el cliente vería «escribiendo…» y nunca
llegaría nada, que es exactamente el síntoma contrario al que se quiere.

**2. Dos envíos, no uno.** El indicador de WhatsApp dura **25 segundos** o
hasta que llega la respuesta, whichever first (documentado por Meta). Un turno
con consulta web pasa de ahí con facilidad — fetch + dos `chatJson`. Se envía
una vez antes del primer turno del modelo y se refresca justo antes de la
espera larga del fetch, que es el único camino que puede exceder 25 s.

**3. El body es el que exige la API, no uno inventado.** La primera versión
enviaba solo `typing_indicator` y los tests la aprobaban — porque mockean el
transporte. La documentación oficial
(`developers.facebook.com/documentation/business-messaging/whatsapp/typing-indicators`,
actualizada 2026-06-17) marca `message_id` como **Required** e incluye siempre
`status: "read"`: en esta API el indicador **es** la operación «marcar leído +
escribiendo», una sola llamada. Se replica el shape completo, idéntico al que
usa `/api/bot/typing`.

**4. Sin `waMessageId` no se envía.** Meta exige el wamid del entrante; si el
último mensaje entrante no lo trae (mensaje no creado por Meta), se omite el
indicador en vez de mandar un body inválido.

**5. Guards: sandbox, solo WhatsApp, sin handoff.** Una conversación de prueba
jamás toca la API real (guardrail del Laboratorio); Instagram, Messenger y
TikTok no tienen este indicador en Cloud API; y con la conversación en manos
de una persona, pintar «escribiendo…» sería mentirle al cliente.

**6. Best-effort.** Si Meta falla, el turno sigue igual y se loguea
`[typing] no se pudo avisar…`. Un indicador nunca puede tumbar una respuesta.

**7. No se refactoriza `/api/bot/typing`.** La ruta del bot hace lo mismo y ya
está probada en producción; tocar un contrato público para eliminar ~25 líneas
duplicadas no es proporcional al riesgo. Queda como deuda consciente: si se
unifica, la función de `src/server/inbox/typing.ts` es la candidata natural.

## Criterios de aceptación

| # | Criterio | Estado |
|---|---|---|
| C1 | En un turno normal del agente, WhatsApp recibe `POST {phone}/messages` con `messaging_product`, `status:"read"`, el `message_id` del entrante y `typing_indicator:{type:"text"}` | ✅ `tests/unit/typing.test.ts` |
| C2 | Conversación `is_test` → cero llamadas a Meta | ✅ |
| C3 | Canal distinto de `whatsapp` → cero llamadas | ✅ |
| C4 | Con `handoff_at` → cero llamadas | ✅ |
| C5 | Sin `waMessageId` → cero llamadas (motivo `no_inbound`) | ✅ |
| C6 | Sin credenciales o con Meta caído → el turno no se tumba | ✅ |
| C7 | El indicador se refresca antes de la espera larga del fetch | ✅ (2.º punto de enganche en `pipeline.ts`) |
| C8 | `typecheck`, `lint`, `test` y `build` en verde | ✅ 1188/1188 |

## Verificación en vivo

El log del servidor debe mostrar `[typing] indicador de escritura enviado`
antes de la respuesta. Si algo falla, `[typing] no se pudo avisar que está
escribiendo: <motivo>` — nunca silencio.

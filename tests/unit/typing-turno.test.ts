import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 031 — el call site: `runAgentTurn` avisa a WhatsApp de que está escribiendo
 * antes de que el modelo piensa la respuesta.
 *
 * `tests/unit/typing.test.ts` prueba la función; éste prueba que el agente la
 * llama de verdad. Sin esto, quitar las dos llamadas de `pipeline.ts`
 * dejaría toda la suite en verde con el indicador muerto.
 */

const graphRequest = vi.fn();
const sendText = vi.fn().mockResolvedValue({ ok: true });

vi.mock("@/lib/meta/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/meta/client")>();
  return { ...original, graphRequest };
});

// El sender no importa aquí: su comportamiento tiene su propia suite.
vi.mock("@/server/inbox/send", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/inbox/send")>();
  return { ...original, sendText };
});

vi.mock("@/lib/ai", () => ({
  chatJson: vi.fn().mockResolvedValue({
    ok: true,
    data: { action: "reply", text: "respuesta del agente" },
    raw: "{}",
  }),
}));

// La fila de Ajustes → IA no existe: se cae al entorno (stubEnv abajo).
vi.mock("@/server/ai/credentials", () => ({
  getAiCredentialPublic: async () => null,
  getAiCredentialSecret: async () => null,
}));

vi.mock("@/server/whatsapp/credentials", () => ({
  getCredentialsByOrg: async () => ({
    phoneNumberId: "1234567890",
    token: "tok_abc",
  }),
}));

// BD simulada: cola de resultados de select + capturas de insert.
const selectQueue: unknown[][] = [];

function thenableChain(rows: unknown[]) {
  const chain: Record<string, unknown> = {};
  for (const m of ["from", "innerJoin", "where", "orderBy", "limit"]) {
    chain[m] = () => chain;
  }
  (chain as { then: unknown }).then = (
    resolve: (v: unknown) => void
  ) => Promise.resolve(rows).then(resolve);
  return chain;
}

vi.mock("@/lib/db", () => ({
  getDb: () => ({
    select: () => thenableChain(selectQueue.shift() ?? []),
    insert: () => ({
      values: (values: unknown) => {
        const chain = {
          onConflictDoNothing: () => chain,
          returning: () => Promise.resolve([values]),
          then: (resolve: (v: unknown) => void) =>
            Promise.resolve([values]).then(resolve),
        };
        return chain;
      },
    }),
    update: () => ({
      set: () => ({
        where: () => {
          const chain = {
            returning: () => Promise.resolve([{}]),
            then: (resolve: (v: unknown) => void) =>
              Promise.resolve([{}]).then(resolve),
          };
          return chain;
        },
      }),
    }),
  }),
  schema: new Proxy(
    {},
    {
      get: (_t, tableName) =>
        new Proxy(
          {},
          { get: (_t2, col) => `${String(tableName)}.${String(col)}` }
        ),
    }
  ),
}));

const WAMID = "wamid.HBgLMTY1MDM4Nzk0";

/** Cola completa para un turno normal: conversación, perfil, historial, kb, etapas. */
function prepararTurno() {
  selectQueue.length = 0;
  selectQueue.push(
    [
      {
        id: "cv_1",
        organizationId: "org_1",
        contactId: "ct_1",
        channel: "whatsapp",
        isTest: false,
        aiEnabled: true,
        handoffAt: null,
        handoffReason: null,
        lastInboundAt: new Date(),
      },
    ],
    [
      {
        id: "agp_1",
        organizationId: "org_1",
        enabled: true,
        name: "Asistente",
        tone: null,
        instructions: null,
        escalationRules: null,
        greeting: null,
      },
    ],
    [
      {
        id: "msg_1",
        direction: "in",
        text: "¿tienen taladros?",
        waMessageId: WAMID,
        createdAt: new Date(),
      },
    ],
    [], // kb
    [] // etapas
  );
}

describe("el agente avisa que está escribiendo (031)", () => {
  beforeEach(() => {
    graphRequest.mockReset();
    sendText.mockClear();
    vi.stubEnv("OPENROUTER_API_TOKEN", "token-test");
  });

  it("envía el indicador antes de que el modelo piensa la respuesta", async () => {
    prepararTurno();

    const { runAgentTurn } = await import("@/server/ai/pipeline");
    await runAgentTurn("cv_1");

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
    // la respuesta igual salió: el indicador jamás interrumpe un turno
    expect(sendText).toHaveBeenCalledTimes(1);
  });
});

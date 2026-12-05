import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CANONICAL_PROFILE_REGISTRY } from "@nexus/assistant-profiles";
import type { AssistantKey } from "@nexus/shared";
import { ProviderError } from "../providers/index.js";
import { CoreExecutionError } from "./errors.js";
import { resolveModelCapabilitiesFor } from "./model-preference.js";
import { MOCK_FREE_MODEL_KEY, createMockProviderAdapter } from "./mock-provider.js";
import { ALICE, OWNER_ID, SCHWI, YUI, conversation, createHarness } from "./test-fixtures.js";

/**
 * Fase 4 — auditoria de seleção: `:free` inegociável, sem fallback silencioso, nada quebrado nas
 * quatro assistentes.
 *
 * Separado de `vivy.phase4.test.ts` de propósito: aquele arquivo prova *a VIVY*; este prova as
 * **regressões** que a chegada dela poderia causar no que já funcionava — política de custo,
 * recusa explícita e comportamento das outras três.
 *
 * Nota (2026-12-04): a exigência de capability `code` da VIVY foi removida — nenhum modelo
 * `:free` do catálogo ao vivo da OpenRouter ganhava essa capability, então ela era a única
 * assistente que nunca respondia (`MODEL_UNAVAILABLE` em produção). Os casos abaixo passaram a
 * provar o comportamento novo (VIVY responde como as demais, sempre com modelo `:free`
 * verificado); o mecanismo de recusa sem downgrade silencioso, quando um perfil *exige* uma
 * capability sem modelo elegível, continua coberto em `catalog-and-selection.test.ts`.
 *
 * O concorrente sem `code` aparece em vários casos porque é ele que torna a escolha observável:
 * com um único modelo `:free` no catálogo, "escolheu o generalista" e "escolheu o único modelo"
 * são a mesma frase. Uma sabotagem em `resolveModelCapabilitiesFor` passava com o catálogo
 * de um modelo só.
 */

const VIVY_ID = "00000000-0000-4000-8000-000000000004";
const GENERALIST = "nexus/mock-generalist:free";

const withCompetitor = () => [
  {
    key: GENERALIST,
    capabilities: ["chat", "system_prompt", "structured_output"] as const,
    contextWindow: 200_000,
  },
];

async function runFor(
  key: AssistantKey,
  options: Parameters<typeof createMockProviderAdapter>[0],
): Promise<{ error: unknown; model: string | undefined; status: string | undefined }> {
  const harness = createHarness({
    adapter: createMockProviderAdapter(options),
    seedConversation: conversation({ assistantIds: [YUI, ALICE, SCHWI, VIVY_ID] }),
  });
  try {
    const response = await harness.engine.execute({
      ownerId: OWNER_ID,
      conversationId: harness.conversationId,
      request: {
        content: [{ type: "text", text: "olá" }],
        requestId: randomUUID(),
        idempotencyKey: `audit-${key}-${randomUUID()}`,
        assistantKey: key,
      },
    });
    return {
      error: undefined,
      model: harness.adapter.calls[0]?.model,
      status: response.execution.status,
    };
  } catch (thrown: unknown) {
    return { error: thrown, model: harness.adapter.calls[0]?.model, status: undefined };
  }
}

describe("Fase 4 — a política `free_only` não é afrouxada para a VIVY", () => {
  it("um modelo de preço desconhecido NÃO é usado para a VIVY", async () => {
    // O ponto exato: um modelo não verificado como gratuito nunca é usado, mesmo que seja
    // o único com a capability desejada. A política de custo é um filtro independente da
    // seleção por capability — aqui os dois modelos estão com preço desconhecido, então
    // não há candidato elegível e a execução falha explicitamente.
    const result = await runFor("vivy", {
      respond: () => "não deveria responder",
      costStatus: "unknown",
      competitorModels: withCompetitor(),
    });

    expect(result.model).toBeUndefined();
    expect(result.error).toBeInstanceOf(ProviderError);
    expect(result.status).toBeUndefined();
  });

  it("o modelo escolhido para a VIVY é `:free` e `free_confirmed`", async () => {
    const harness = createHarness({
      adapter: createMockProviderAdapter({
        respond: () => "ok",
        competitorModels: withCompetitor(),
      }),
      seedConversation: conversation({ assistantIds: [YUI, ALICE, SCHWI, VIVY_ID] }),
    });

    const response = await harness.engine.execute({
      ownerId: OWNER_ID,
      conversationId: harness.conversationId,
      request: {
        content: [{ type: "text", text: "olá" }],
        requestId: randomUUID(),
        idempotencyKey: `vivy-free-${randomUUID()}`,
        assistantKey: "vivy",
      },
    });

    // Sem a exigência de `code`, a VIVY escolhe como as demais: o generalista de contexto
    // maior (200k) vence o modelo simulado (32k). O que não mudou é a garantia de custo.
    expect(response.modelSelection.modelKey).toBe(GENERALIST);
    expect(response.modelSelection.modelKey.endsWith(":free")).toBe(true);
    expect(response.modelSelection.freeEligibility.costStatus).toBe("free_confirmed");
    expect(response.modelSelection.freeEligibility.eligible).toBe(true);
  });
});

describe("Fase 4 — sem fallback silencioso para modelo incompatível", () => {
  it("modelo único sem `code` → a VIVY responde (exigência removida em 2026-12-04)", async () => {
    // Antes da remoção, este cenário falhava com `MODEL_UNAVAILABLE` e nenhuma chamada ao
    // provedor — e era exatamente o que acontecia em produção, onde nenhum modelo `:free`
    // tinha `code`. O mecanismo de recusa sem downgrade silencioso continua valendo para um
    // perfil que *exija* uma capability sem modelo elegível (coberto em
    // `catalog-and-selection.test.ts`); só a VIVY não exige mais `code`.
    const result = await runFor("vivy", {
      respond: () => "Resposta da VIVY.",
      capabilities: ["chat", "system_prompt", "structured_output"],
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe("succeeded");
    expect(result.model).toBe(MOCK_FREE_MODEL_KEY);
  });

  it("o erro de seleção não é degradado para `succeeded` dentro de uma execução aceita", async () => {
    // Sem `catch` silencioso: quando não há modelo elegível, a execução não termina com
    // status de sucesso. O `run` pode ser registrado como falho na persistência, mas a
    // resposta **não** sai como `succeeded`. Aqui o modelo é pago, então não há candidato
    // `:free` verificado — o mesmo caminho de erro que o teste anterior exercia via `code`.
    const result = await runFor("vivy", {
      respond: () => "não deveria responder",
      capabilities: ["chat"],
      costStatus: "paid",
    });
    expect(result.status).not.toBe("succeeded");
    expect(result.status).toBeUndefined();
    expect(result.error).toBeInstanceOf(ProviderError);
    expect((result.error as ProviderError).code).toBe("MODEL_UNAVAILABLE");
  });

  it("um concorrente com contexto enorme agora vence para a VIVY", async () => {
    // Nenhum dos dois tem `code` — e, sem a exigência, o maior contexto volta a ser o
    // critério. Antes da remoção, este cenário falhava com `MODEL_UNAVAILABLE`.
    const result = await runFor("vivy", {
      respond: () => "Resposta da VIVY.",
      capabilities: ["chat", "system_prompt"],
      competitorModels: [
        {
          key: GENERALIST,
          capabilities: ["chat", "system_prompt", "reasoning"],
          contextWindow: 1_000_000,
        },
      ],
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("succeeded");
    expect(result.model).toBe(GENERALIST);
  });

  it("nenhuma das quatro assistentes exige `code`", async () => {
    // Se alguém aplicasse uma exigência a toda execução — em vez de derivá-la do perfil —,
    // as assistentes perderiam modelos compatíveis sem que nenhum teste de VIVY falhasse.
    // Desde 2026-12-04, nem a VIVY exige mais nada além de chat.
    for (const key of ["yui", "alice", "schwi", "vivy"] as const) {
      expect(resolveModelCapabilitiesFor(CANONICAL_PROFILE_REGISTRY.getByKey(key)!)).toEqual([
        "chat",
      ]);
    }
  });
});

describe("Fase 4 — as quatro assistentes executam", () => {
  it("cada uma responde, todas com o generalista de maior contexto", async () => {
    // Desde 2026-12-04 a VIVY não exige mais `code`, então as quatro usam a mesma seleção:
    // o generalista (200k) vence o modelo simulado (32k). Antes da remoção, só a VIVY era
    // servida pelo modelo com `code` — e em produção, onde nenhum `:free` tinha `code`, ela
    // não era servida por modelo nenhum.
    for (const key of ["yui", "alice", "schwi", "vivy"] as const) {
      const harness = createHarness({
        adapter: createMockProviderAdapter({
          respond: () => `Resposta de ${key}.`,
          competitorModels: withCompetitor(),
        }),
        seedConversation: conversation({ assistantIds: [YUI, ALICE, SCHWI, VIVY_ID] }),
      });

      const response = await harness.engine.execute({
        ownerId: OWNER_ID,
        conversationId: harness.conversationId,
        request: {
          content: [{ type: "text", text: "olá" }],
          requestId: randomUUID(),
          idempotencyKey: `all-four-${key}-${randomUUID()}`,
          assistantKey: key,
        },
      });

      expect(response.execution.status, `${key} não respondeu`).toBe("succeeded");
      expect(harness.adapter.calls.length, `${key} fez chamadas demais`).toBe(1);

      const usedModel = harness.adapter.calls[0]!.model;
      expect(usedModel, `${key} não usou o generalista`).toBe(GENERALIST);
    }
  });

  it("o `assistantKey` de VIVY é aceito pelo contrato e o de uma chave inválida não", async () => {
    const harness = createHarness({
      adapter: createMockProviderAdapter({ respond: () => "ok" }),
      seedConversation: conversation({ assistantIds: [YUI, ALICE, SCHWI, VIVY_ID] }),
    });

    // Chave inexistente continua sendo erro de contrato — a Fase 4 não abriu a enumeração.
    const error = await harness.engine
      .execute({
        ownerId: OWNER_ID,
        conversationId: harness.conversationId,
        request: {
          content: [{ type: "text", text: "olá" }],
          requestId: randomUUID(),
          idempotencyKey: `invalid-key-${randomUUID()}`,
          assistantKey: "vivy2" as AssistantKey,
        },
      })
      .then(() => undefined)
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(CoreExecutionError);
  });

  it("VIVY não recebe ferramentas: nenhuma execução tenta avaliar permissão de tool", async () => {
    // `tools: []` é a expressão de "somente chat". Este teste garante que a fase não introduziu um
    // caminho de execução de ferramenta ao lado da conversa.
    const vivy = CANONICAL_PROFILE_REGISTRY.getByKey("vivy")!;
    expect(vivy.tools).toEqual([]);
    for (const profile of CANONICAL_PROFILE_REGISTRY.list()) {
      expect(profile.tools.filter((tool) => tool.enabledByDefault)).toEqual([]);
    }
  });
});

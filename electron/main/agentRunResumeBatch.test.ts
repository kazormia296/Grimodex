import { describe, expect, it } from "vitest";
import { AGENT_RUN_FIXED_TEXT_LOCALES as locales } from "../shared/agentRunFixedTextLocales.js";
import {
  reconcileApprovalLedger,
  type ApprovalLedgerAction,
} from "./agentRunReconcileApproval.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import { foldBatchResume } from "./agentRunResumeBatch.js";
import { toBatchFixedTexts } from "./agentRunResumeFixedTexts.js";

type FoldInput = Parameters<typeof foldBatchResume>[0];
type StopReason = Extract<
  ReturnType<typeof foldBatchResume>,
  { kind: "stop" }
>["reason"];

const fixedTexts = {
  fixed_rejected: "却下",
  fixed_unexecuted: "未実行",
  fixed_superseded: "置換済み",
  fixed_expired: "期限切れ",
  fixed_failed: "失敗",
  fixed_executed: "実行済み",
  stripped: "保存結果の版が一致しない",
};

const savedResult = {
  toolUseId: "last",
  content: "保存済みの本文",
  isError: false,
  summary: "保存済みの要約",
  tokensUsed: 7,
  basis: [
    { sourceKind: "codex_entry" as const, sourceId: "codex", version: "3" },
  ],
  exposure: [
    { entryId: "codex", entryVersion: 3, appliedPhases: [], released: false },
  ],
};

// renderer は判定しないので、basis と露出は batch に載せない（結果の 5 欄だけ）。
const projected = (
  { toolUseId, content, isError, summary, tokensUsed }: typeof savedResult,
  id = toolUseId,
) => ({ toolUseId: id, content, isError, summary, tokensUsed });

function ledgerRow(
  toolCallId: string,
  executionId: string,
  name = "get_codex_entry",
): AgentRunLedgerEntry {
  return {
    toolCallId,
    executionId,
    name,
    canonicalArgs:
      name === "search_codex"
        ? { query: "テスト" }
        : { id: "codex", fields: ["本文"] },
    argsDigest: "args",
    chatMessageId: "assistant",
    mainOwnedProvenanceId: "",
    model: "model",
    capabilityState: "not_issued",
    executionState: "pending",
  };
}

function fixture(
  action: ApprovalLedgerAction = "reuse_result",
  name = "get_codex_entry",
): FoldInput {
  return {
    checkpoint: {
      phase: "batch",
      counters: {
        totalCalls: 1,
        userQuestionCalls: 0,
        totalTokens: 7,
        limitMessageInserted: false,
        limitReason: null,
        research: { callCount: 1 },
        uiOperations: { attempts: 2 },
        ir: { calls: 1, chars: 10 },
        tokensIn: 23,
        tokensOut: null,
        cost: 0.125,
      },
      limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
      conversation: [
        {
          executionId: "response-1",
          text: "最初の応答",
          thinkingBlocks: [],
          toolUseIds: ["prior"],
          results: [{ ...savedResult, toolUseId: "prior" }],
        },
        {
          executionId: "response-2",
          text: "最後の応答",
          thinkingBlocks: [
            {
              type: "thinking",
              content: "署名あり",
              signature: "sig",
              extra: "omitted",
            },
            { type: "thinking", content: "署名が空", signature: "" },
            { type: "thinking", content: "署名なし" },
            { type: "text", content: "thinking 以外", signature: "sig" },
          ],
          toolUseIds: ["last"],
          results: [savedResult],
        },
      ],
    },
    ledger: [
      ledgerRow("last", "response-2", name),
      ledgerRow("prior", "response-1", name),
    ],
    projectId: "project",
    actions: [
      { toolCallId: "last", action },
      { toolCallId: "prior", action: "reuse_result" },
    ],
    judgement: { kind: "continue" },
    fixedTexts,
    maxBytes: 40_000,
  };
}

function fold(input: FoldInput) {
  const result = foldBatchResume(input);
  expect(result.kind).toBe("ok");
  if (result.kind === "stop") throw new Error(result.reason);
  return result.batch;
}

function expectStop(input: FoldInput, reason: StopReason) {
  expect(foldBatchResume(input)).toEqual({ kind: "stop", reason });
}

function deepFreeze(value: unknown) {
  if (value !== null && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
}

const fixedActions = [
  "fixed_rejected",
  "fixed_unexecuted",
  "fixed_superseded",
  "fixed_expired",
  "fixed_failed",
  "fixed_executed",
] as const;

describe("最後の応答の突き合わせ", () => {
  it.each(fixedActions)("%s を固定結果にする", (action) => {
    const isError = action !== "fixed_executed";
    const summary = fixedTexts[action];
    expect(fold(fixture(action)).turns[1].results).toEqual([
      {
        toolUseId: "last",
        content: isError ? `Error: ${summary}` : summary,
        isError,
        summary,
        tokensUsed: 0,
      },
    ]);
  });

  it.each(["get_codex_entry", "search_codex"])(
    "%s の reuse_result で保存した結果の 5 欄だけを写し、basis と露出は渡さない",
    (name) => {
      const [result] = fold(fixture("reuse_result", name)).turns[1].results;
      expect(result).toStrictEqual(projected(savedResult));
      expect(Object.keys(result)).not.toContain("basis");
      expect(Object.keys(result)).not.toContain("exposure");
    },
  );

  it.each(["execute", "reissue_card"] as const)(
    "%s を未完了のままにする",
    (action) => {
      const input = fixture(action);
      input.checkpoint.conversation[1].results = [];
      const result = foldBatchResume(input);
      expect(result.kind).toBe("ok");
      if (result.kind !== "ok") throw new Error(result.reason);
      expect(result.batch.phase).toBe("batch");
      expect(result.batch.turns[1].results).toEqual([]);
      expect(result.hasReissueCard).toBe(action === "reissue_card");
    },
  );

  it("全て履歴なら reissue_card の action があっても再発行を知らせない", () => {
    const input = fixture("reissue_card");
    input.checkpoint.phase = "awaiting_response";
    const result = foldBatchResume(input);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error(result.reason);
    expect(result.hasReissueCard).toBe(false);
    expect(result.batch.turns[1].results).toEqual([projected(savedResult)]);
  });

  it("指定された履歴の失敗を最後の応答と同じ固定の「実行済み」にする", () => {
    const input = fixture("fixed_executed");
    const [prior] = input.checkpoint.conversation;
    prior.results[0].isError = true;
    input.ledger = input.ledger.map((row) => ({
      ...row,
      name: "update_foreshadow",
      capabilityState: "consumed",
      executionState: "committed",
    }));
    input.actions = input.actions.map((row) => ({
      ...row,
      action: "fixed_executed",
    }));
    const batch = fold(input);
    expect(batch.turns.map(({ results }) => results)).toEqual(
      ["prior", "last"].map((toolUseId) => [
        {
          toolUseId,
          content: fixedTexts.fixed_executed,
          isError: false,
          summary: fixedTexts.fixed_executed,
          tokensUsed: 0,
        },
      ]),
    );
  });

  it.each(["stop_and_show", "unknown"] as const)(
    "%s が1件混じると回全体を止める",
    (action) => {
      const input = fixture();
      input.checkpoint.conversation[1].toolUseIds.push("other");
      input.ledger = [...input.ledger, ledgerRow("other", "response-2")];
      input.actions = [
        ...input.actions,
        { toolCallId: "other", action: action as ApprovalLedgerAction },
      ];
      expectStop(input, "stop_and_show");
    },
  );

  it.each([
    { label: "不足", ids: [] },
    { label: "余り", ids: ["last", "other"] },
    { label: "同数でID不一致", ids: ["other"] },
    { label: "同数で重複", ids: ["last", "last"], tools: ["last", "other"] },
  ])("actions の $label を止める", ({ ids, tools = ["last"] }) => {
    const input = fixture();
    input.checkpoint.conversation[1].toolUseIds = tools;
    input.actions = [
      input.actions[1],
      ...ids.map((toolCallId) => ({
        toolCallId,
        action: "reuse_result" as const,
      })),
    ];
    expectStop(input, "malformed");
  });

  it("reuse_result の保存結果が無いと止める", () => {
    const input = fixture();
    input.checkpoint.conversation[1].results = [];
    expectStop(input, "malformed");
  });
});

describe("Codex 書込みの承認が成立しなかった場合", () => {
  function ended(
    history = false,
    action: ApprovalLedgerAction = "fixed_rejected",
  ) {
    const input = fixture();
    const turn = history ? 0 : 1;
    const response = input.checkpoint.conversation[turn];
    const [toolUseId] = response.toolUseIds;
    const row = {
      ...ledgerRow(toolUseId, response.executionId, "update_codex_entry"),
      capabilityState: "awaiting_approval",
      executionState: "pending",
    } satisfies AgentRunLedgerEntry;
    const summary = locales.ja.rejected;
    response.results = [
      {
        toolUseId,
        summary,
        content: `Error: ${summary}`,
        isError: true,
        tokensUsed: 0,
        exposure: [],
      },
    ];
    input.ledger = input.ledger.map((r) =>
      r.toolCallId === toolUseId ? row : r,
    );
    input.actions = input.actions.map((r) =>
      r.toolCallId === toolUseId ? { ...r, action } : r,
    );
    input.fixedTexts = toBatchFixedTexts(locales.en);
    return { input, row, response, saved: response.results[0], turn };
  }

  for (const history of [false, true]) {
    it(`却下を現在の言語で作り直す（履歴=${history}）`, () => {
      const { input, saved, turn } = ended(history);
      const result = foldBatchResume(input);
      if (result.kind !== "ok") throw new Error(result.reason);
      const summary = locales.en.rejected;
      expect(result.batch.turns[turn].results).toStrictEqual([
        {
          toolUseId: saved.toolUseId,
          summary,
          content: `Error: ${summary}`,
          isError: true,
          tokensUsed: 0,
        },
      ]);
      expect(result.emptyExposureToolCallIds.size).toBe(0);
      expect(result.adoptedCreateIds).toEqual([]);
    });

    it.each([
      ["fixed_rejected", locales.ja.notExecuted, locales.en.rejected],
      ["fixed_superseded", locales.ja.rejected, locales.en.notExecuted],
    ] as const)(
      `%s では別の結末を示す保存結果も使わない（履歴=${history}）`,
      (action, text, summary) => {
        const { input, saved, turn } = ended(history, action);
        delete saved.exposure;
        Object.assign(saved, {
          content: `Error: ${text}`,
          summary: text,
          isError: false,
          tokensUsed: 17,
        });
        expect(fold(input).turns[turn].results).toStrictEqual([
          {
            toolUseId: saved.toolUseId,
            content: `Error: ${summary}`,
            summary,
            isError: true,
            tokensUsed: 0,
          },
        ]);
      },
    );

    it.each([
      ["非空露出", { exposure: savedResult.exposure }],
      ["不正な露出", { exposure: null }],
      ["basis", { basis: [] }],
      ["contentOmitted", { contentOmitted: true }],
    ] as const)(`却下の %s を拒む（履歴=${history}）`, (_label, patch) => {
      const { input, saved } = ended(history);
      Object.assign(saved, patch);
      expectStop(input, "unverifiable_result");
    });
  }

  it.each(["pending", "failed"] as const)(
    "未発行・%s の対象変更では保存結果の有無を問わず固定文を返す",
    (executionState) => {
      const { input, row, saved, response } = ended(false, "fixed_superseded");
      Object.assign(row, { capabilityState: "not_issued", executionState });
      const summary = locales.en.notExecuted;
      Object.assign(saved, { summary, content: `Error: ${summary}` });
      input.fixedTexts = toBatchFixedTexts(locales.ja);
      expect(fold(input).turns[1].results[0].summary).toBe(
        locales.ja.notExecuted,
      );
      response.results = [];
      expect(foldBatchResume(input)).toMatchObject({
        kind: "ok",
        emptyExposureToolCallIds: new Set([row.toolCallId]),
      });
    },
  );

  it.each([
    { capabilityState: "approved" },
    { capabilityState: "issued" },
    { capabilityState: "consumed" },
    { capabilityState: "unknown" },
    { executionState: "committed" },
    { executionState: "executing" },
    { executionState: "unknown" },
  ])("台帳が %o なら新規作成も再利用もしない", (patch) => {
    const { input, row, response } = ended();
    Object.assign(row, patch);
    expectStop(input, "unverifiable_result");
    response.results = [];
    expectStop(input, "unverifiable_result");
  });

  it.each([
    ["issued", "committed"],
    ["consumed", "pending"],
    ["consumed", "failed"],
  ] as const)(
    "更新の受領が正しくても %s・%s は通さない",
    (capabilityState, executionState) => {
      const { input, row, saved } = ended(false, "reuse_result");
      Object.assign(row, { capabilityState, executionState });
      Object.assign(saved, {
        isError: false,
        content: JSON.stringify({ id: "codex" }),
        summary: "Updated codex entry codex",
      });
      expectStop(input, "unverifiable_result");
    },
  );

  it.each(["none", "approved", "expired", "pending"] as const)(
    "承認が %s なら同じ未実行の文でも再利用しない",
    (interactionState) => {
      const { input, saved, row } = ended();
      const summary = locales.ja.notExecuted;
      Object.assign(saved, { summary, content: `Error: ${summary}` });
      const [action] = reconcileApprovalLedger([
        {
          ...row,
          kind: "write",
          interactionState,
          isProposal: false,
          savedResult: "error",
        },
      ]);
      input.actions = [action, input.actions[1]];
      expectStop(input, "unverifiable_result");
    },
  );

  it.each([
    "fixed_unexecuted",
    "fixed_expired",
    "fixed_failed",
    "fixed_executed",
    "reuse_result",
    "reissue_card",
  ] as const)("%s では露出のない保存結果を通さない", (action) => {
    const { input, saved } = ended(false, action);
    delete saved.exposure;
    expectStop(input, "unverifiable_result");
  });

  it.each(fixedActions)(
    "%s で新たに露出を記録する呼び出しを限定する",
    (action) => {
      const { input, response, row } = ended(false, action);
      response.results = [];
      if (action === "fixed_executed")
        Object.assign(row, {
          capabilityState: "consumed",
          executionState: "committed",
        });
      const marked =
        action === "fixed_rejected" || action === "fixed_superseded";
      const result = foldBatchResume(input);
      if (result.kind !== "ok") throw new Error(result.reason);
      expect([...result.emptyExposureToolCallIds]).toEqual(
        marked ? [row.toolCallId] : [],
      );
      expect(result.adoptedCreateIds).toEqual([]);
    },
  );
});

describe("再開判定", () => {
  it.each(["blocked_hidden", "unverifiable", "unavailable"] as const)(
    "%s は回全体を止める",
    (kind) => expectStop({ ...fixture(), judgement: { kind } }, "blocked"),
  );

  it.each([
    { phase: "batch", toolCallId: "last", turn: 1, reruns: true },
    { phase: "batch", toolCallId: "prior", turn: 0, reruns: false },
    { phase: "awaiting_response", toolCallId: "last", turn: 1, reruns: false },
  ] as const)(
    "$phase の $toolCallId を strip する",
    ({ phase, toolCallId, turn, reruns }) => {
      const input = fixture();
      input.checkpoint.phase = phase;
      input.judgement = { kind: "strip", toolCallIds: [toolCallId] };
      const batch = fold(input);
      expect(batch.turns[turn].toolUses.map(({ id }) => id)).toEqual([
        toolCallId,
      ]);
      expect(batch.turns[turn].results).toEqual(
        reruns
          ? []
          : [
              {
                toolUseId: toolCallId,
                content: "Error: " + fixedTexts.stripped,
                isError: true,
                summary: fixedTexts.stripped,
                tokensUsed: 0,
              },
            ],
      );
    },
  );

  it.each(["absent", "last"])(
    "結果がない ID %s の strip を止める",
    (toolCallId) => {
      const input = fixture("execute");
      input.checkpoint.conversation[1].results = [];
      input.judgement = { kind: "strip", toolCallIds: [toolCallId] };
      expectStop(input, "unverifiable_result");
    },
  );

  it.each([
    ["get_codex_entry", 1],
    ["get_codex_entry", 0],
    ["search_codex", 1],
    ["search_codex", 0],
  ] as const)("%s の再利用で露出の欄が欠けた応答 %s を止める", (name, turn) => {
    const input = fixture("reuse_result", name);
    const result = { ...input.checkpoint.conversation[turn].results[0] };
    delete result.exposure;
    input.checkpoint.conversation[turn].results = [result];
    expectStop(input, "unverifiable_result");
  });

  it.each([1, 0])(
    "basis の欄が無くても露出があれば再利用する（basis の照合は判定の入力を作る段）。応答 %s",
    (turn) => {
      const input = fixture();
      const result = { ...input.checkpoint.conversation[turn].results[0] };
      delete result.basis;
      input.checkpoint.conversation[turn].results = [result];
      expect(fold(input).turns[turn].results).toEqual([
        projected(result as typeof savedResult),
      ]);
    },
  );

  it("分類が none の道具は根拠なしで保存結果を再利用する", () => {
    const input = fixture();
    const { toolUseId, content, isError, summary, tokensUsed } = savedResult;
    const result = { toolUseId, content, isError, summary, tokensUsed };
    input.checkpoint.conversation[1].results = [result];
    input.ledger = [{ ...input.ledger[0], name: "get_scene" }, input.ledger[1]];
    expect(fold(input).turns[1].results).toEqual([result]);
  });

  it.each([
    { turn: 1, reruns: true, id: "last" },
    { turn: 0, reruns: false, id: "prior" },
  ])(
    "本文を保存しない結果（search_events）は必ず外す。応答 $turn",
    ({ turn, reruns, id }) => {
      const input = fixture();
      input.ledger = input.ledger.map((entry) =>
        entry.toolCallId === id ? { ...entry, name: "search_events" } : entry,
      );
      input.checkpoint.conversation[turn].results = [
        {
          toolUseId: id,
          summary: "検索",
          tokensUsed: 1,
          isError: false,
          contentOmitted: true,
        },
      ];
      const batch = fold(input);
      expect(batch.turns[turn].results).toEqual(
        reruns
          ? []
          : [
              {
                toolUseId: id,
                content: "Error: " + fixedTexts.stripped,
                isError: true,
                summary: fixedTexts.stripped,
                tokensUsed: 0,
              },
            ],
      );
    },
  );
});

describe("バッチの形と整合性", () => {
  it("深く凍結した入力から出力の4キーと署名付き thinking を組み立てる", () => {
    const input = structuredClone(fixture());
    deepFreeze(input);
    const { counters, limits } = input.checkpoint;
    expect(fold(input)).toStrictEqual({
      turns: [
        {
          executionId: "response-1",
          text: "最初の応答",
          thinkingBlocks: [],
          toolUses: [
            {
              id: "prior",
              name: "get_codex_entry",
              input: input.ledger[1].canonicalArgs,
            },
          ],
          results: [projected(savedResult, "prior")],
        },
        {
          executionId: "response-2",
          text: "最後の応答",
          thinkingBlocks: [{ thinking: "署名あり", signature: "sig" }],
          toolUses: [
            {
              id: "last",
              name: "get_codex_entry",
              input: input.ledger[0].canonicalArgs,
            },
          ],
          results: [projected(savedResult)],
        },
      ],
      counters,
      phase: "batch",
      savedLimits: limits,
    });
  });

  it.each([
    ["awaiting_response", "awaiting_response"],
    ["batch", "batch"],
    ["approval", "batch"],
    ["question", null],
    ["terminal", null],
    ["unknown", null],
  ] as const)("phase %s を %s に畳む", (phase, expected) => {
    const input = fixture();
    input.checkpoint.phase = phase as FoldInput["checkpoint"]["phase"];
    if (expected === null) expectStop(input, "malformed");
    else expect(fold(input).phase).toBe(expected);
  });

  it.each([
    { label: "行なし", rows: [] },
    { label: "別の応答", rows: [{ executionId: "response-3" }] },
    { label: "重複行", rows: [{}, {}] },
    { label: "名前が空", rows: [{ name: "" }] },
    { label: "引数が配列", rows: [{ canonicalArgs: [] }] },
    { label: "引数が null", rows: [{ canonicalArgs: null }] },
    { label: "引数が原始値", rows: [{ canonicalArgs: "文字列" }] },
  ])("台帳の $label を止める", ({ rows }) => {
    const input = fixture();
    const [last, prior] = input.ledger;
    input.ledger = [prior, ...rows.map((row) => ({ ...last, ...row }))];
    expectStop(input, "ledger_mismatch");
  });

  it.each(["batch", "awaiting_response"] as const)(
    "%s の完了済み応答の結果欠けを止める",
    (phase) => {
      const input = fixture();
      input.checkpoint.phase = phase;
      input.checkpoint.conversation[phase === "batch" ? 0 : 1].results = [];
      expectStop(input, "malformed");
    },
  );

  it("応答をまたいで ID が重複すると止める", () => {
    const input = fixture();
    input.checkpoint.conversation[1].toolUseIds = ["prior"];
    input.ledger = [...input.ledger, ledgerRow("prior", "response-2")];
    input.actions = [{ toolCallId: "prior", action: "reuse_result" }];
    expectStop(input, "ambiguous_id");
  });

  it.each([
    ["counters", "totalCalls"],
    ["counters", "ir"],
    ["limits", "maxUserQuestions"],
  ] as const)("%s の %s 欠けを止める", (field, key) => {
    const input = fixture();
    Reflect.deleteProperty(input.checkpoint[field], key);
    expectStop(input, "malformed");
  });

  it.each([
    ["counters", { tokensOut: "0" }],
    ["counters", { ir: { calls: 0, chars: false } }],
    ["limits", { tokenBudget: "19200" }],
  ] as const)("%s の型違い %j を止める", (field, fields) => {
    const input = fixture();
    Object.assign(input.checkpoint[field], fields);
    expectStop(input, "malformed");
  });

  it("UTF-8 の上限ちょうどで通し、1 byte 超で止める", () => {
    const input = fixture();
    const json = JSON.stringify(fold(input));
    const bytes = new TextEncoder().encode(json).length;
    expect(bytes).toBeGreaterThan(json.length);
    expect(foldBatchResume({ ...input, maxBytes: bytes }).kind).toBe("ok");
    expectStop({ ...input, maxBytes: bytes - 1 }, "too_large");
  });

  it("JSON 化できない引数は停止結果で返す", () => {
    const input = fixture();
    const canonicalArgs: Record<string, unknown> = {};
    canonicalArgs.self = canonicalArgs;
    input.ledger = [{ ...input.ledger[0], canonicalArgs }, input.ledger[1]];
    expectStop(input, "malformed");
  });
});

it("renderer の done に再利用結果と固定結果だけを載せる", async () => {
  // renderer の module 解決は Vitest に任せる。Electron の tsc は NodeNext を使う。
  const rendererModule = "../../src/features/chat/agent/agentLoopResume.ts";
  const { rebuildAgentLoopResume } = await import(rendererModule);
  const input = fixture();
  const orderedActions = [
    "reuse_result",
    ...fixedActions,
    "execute",
    "reissue_card",
  ] as const;
  const ids = orderedActions.map((action) =>
    action === "reuse_result" ? "last" : action,
  );
  input.checkpoint.conversation[1].toolUseIds = ids;
  input.actions = [
    input.actions[1],
    ...orderedActions
      .map((action, index) => ({ toolCallId: ids[index], action }))
      .reverse(),
  ];
  input.ledger = [
    ...input.ledger,
    ...ids
      .slice(1)
      .reverse()
      .map((id) => ({
        ...ledgerRow(id, "response-2"),
        name: id === "execute" ? "get_scene" : "update_foreshadow",
      })),
  ];

  const batch = fold(input);
  expect(batch.turns[1].toolUses.map(({ id }) => id)).toEqual(ids);
  const { resume } = rebuildAgentLoopResume({
    ...batch,
    currentLimits: batch.savedLimits,
    callLimitMessage: "",
    tokenBudgetMessage: "",
  });
  expect([...resume.batch!.done.keys()]).toEqual(["last", ...fixedActions]);
});

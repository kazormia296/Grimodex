import { afterEach, expect, it, vi } from "vitest";
import * as resumeJudge from "../shared/agentRunResumeJudge.js";
import { isAgentRunResumeResponse } from "../shared/agentRunResumeWire.js";
import { buildSceneTimeIndex } from "../shared/readDomain/features/codex/context/sceneTimeIndex.js";
import { ReadFailure } from "./agentRunInterrupted.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import { buildAdoptedBatchCheckpoint } from "./agentRunResumeAdopted.js";
import { assembleBatchResume } from "./agentRunResumeAssemble.js";
import * as resumeContent from "./agentRunResumeContent.js";
import * as toolKinds from "./agentRunToolKind.js";

type Deps = Parameters<typeof assembleBatchResume>[0];
type Input = Parameters<typeof assembleBatchResume>[1];
type SavedResult =
  Input["checkpoint"]["conversation"][number]["results"][number];
type Stop = Extract<
  Awaited<ReturnType<typeof assembleBatchResume>>,
  { kind: "stop" }
>;

const sceneBasis = {
  sourceKind: "tree_node",
  sourceId: "scene",
  version: "1",
} as const;
const codexBasis = {
  sourceKind: "codex_entry",
  sourceId: "entry",
  version: "1",
} as const;
const exposedEntry = {
  entryId: "entry",
  entryVersion: 1,
  appliedPhases: [],
  released: false,
};
const entryNow = {
  id: "entry",
  version: 2,
  contextMode: "always",
  content: "",
  summary: null,
};
const now: resumeJudge.ResumeJudgeNow = {
  entries: [entryNow],
  phases: [],
  sceneTimeIndex: {
    ...buildSceneTimeIndex([]),
    readingOrder: new Map([["scene", 0]]),
    liveSceneCount: 1,
  },
  resolutionMode: { kind: "resolved", mode: "reading" },
};
const createdAt = "2026-12-04T00:00:00.000Z";

function ledgerRow(
  toolCallId: string,
  name: string,
  executionId = "latest",
): AgentRunLedgerEntry {
  return {
    toolCallId,
    executionId,
    name,
    canonicalArgs: { id: "scene", parts: ["概要"] },
    argsDigest: "digest",
    chatMessageId: "assistant",
    mainOwnedProvenanceId: "",
    model: "model",
    capabilityState: "not_issued",
    executionState: "pending",
  };
}

function saved(
  toolUseId: string,
  fields: Pick<SavedResult, "basis" | "exposure"> = {},
): SavedResult {
  return {
    toolUseId,
    content: "保存済みの本文",
    isError: false,
    summary: "要約",
    tokensUsed: 7,
    ...fields,
  };
}

function fixture() {
  const checkpoint: Input["checkpoint"] = {
    v: 1,
    route: "legacy",
    origin: {
      user: {
        id: "user",
        createdAt,
        content: "作者の依頼",
        mentionedSceneIds: [],
      },
      assistant: { id: "assistant", createdAt },
    },
    turn: {
      activeSceneId: "scene",
      effectiveSceneId: "scene",
      mentionedSceneIds: [],
      mentionedCodexIds: [],
      commandInstruction: null,
    },
    limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
    counters: {
      totalCalls: 1,
      userQuestionCalls: 0,
      totalTokens: 7,
      limitMessageInserted: false,
      limitReason: null,
      research: { callCount: 0 },
      uiOperations: { attempts: 0 },
      ir: { calls: 0, chars: 0 },
      tokensIn: null,
      tokensOut: null,
      cost: null,
    },
    conversation: [
      {
        executionId: "latest",
        text: "最後の応答",
        thinkingBlocks: [],
        toolUseIds: ["call"],
        results: [saved("call", { basis: [sceneBasis] })],
      },
    ],
    injection: { items: [], unrecorded: false },
    phase: "batch",
    question: null,
  };
  const input = {
    projectId: "project",
    checkpoint,
    ledger: [ledgerRow("call", "get_scene")],
    fixedTexts: {
      fixed_rejected: "却下",
      fixed_unexecuted: "未実行",
      fixed_superseded: "置換済み",
      fixed_expired: "期限切れ",
      fixed_failed: "失敗",
      fixed_executed: "実行済み",
      stripped: "保存結果の版が一致しない",
    },
    maxBytes: 40_000,
  } satisfies Input;
  const readCurrent = vi.fn<Deps["readCurrent"]>().mockResolvedValue({
    kind: "ok",
    now,
    current: new Map([["tree_node:scene", "1"]]),
  });
  const interactionState = vi
    .fn<Awaited<ReturnType<Deps["readInteractionStates"]>>>()
    .mockReturnValue("none");
  const readInteractionStates = vi
    .fn<Deps["readInteractionStates"]>()
    .mockResolvedValue(interactionState);
  return {
    input,
    deps: { readCurrent, readInteractionStates },
    interactionState,
  };
}

afterEach(() => vi.restoreAllMocks());

it.each([
  {
    label: "記録不完全",
    reason: "records_incomplete",
    reads: [0, 0],
    setup: ({ input }) => {
      delete input.checkpoint.injection;
    },
  },
  {
    label: "未知名は記録検査で止まる",
    reason: "records_incomplete",
    reads: [0, 0],
    setup: ({ input }) => {
      input.ledger[0] = ledgerRow("call", "unknown");
    },
  },
  {
    label: "最後の応答の isError が boolean 以外なら固定結果にせず止める",
    reason: "malformed",
    reads: [0, 0],
    setup: ({ input }) => {
      input.ledger[0] = {
        ...ledgerRow("call", "update_foreshadow"),
        capabilityState: "consumed",
        executionState: "committed",
      };
      Object.assign(input.checkpoint.conversation[0].results[0], {
        isError: "false",
      });
    },
  },
  {
    label: "現在値が検証不能",
    reason: "unverifiable",
    reads: [1, 0],
    setup: ({ deps }) => {
      deps.readCurrent.mockResolvedValue({ kind: "unverifiable" });
    },
  },
  {
    label: "露出が hidden に変化",
    reason: "blocked_hidden",
    reads: [1, 0],
    setup: ({ input, deps }) => {
      input.checkpoint.injection = { items: [exposedEntry], unrecorded: false };
      deps.readCurrent.mockResolvedValue({
        kind: "ok",
        now: { ...now, entries: [{ ...entryNow, contextMode: "hidden" }] },
        current: new Map(),
      });
    },
  },
  {
    label: "露出の判定が検証不能",
    reason: "unverifiable",
    reads: [1, 0],
    setup: ({ input }) => {
      input.checkpoint.injection = {
        items: [{ ...exposedEntry, entryVersion: -1 }],
        unrecorded: false,
      };
    },
  },
  {
    label: "露出の判定が利用不能",
    reason: "unavailable",
    reads: [1, 0],
    // 現行の readCurrent の戻り値からは unavailable を作れない。
    setup: () => {
      vi.spyOn(resumeJudge, "judgeResume").mockReturnValueOnce({
        kind: "unavailable",
      });
    },
  },
  {
    label: "basis の現在版が未取得",
    reason: "unverifiable",
    reads: [1, 0],
    setup: ({ deps }) => {
      deps.readCurrent.mockResolvedValue({
        kind: "ok",
        now,
        current: new Map(),
      });
    },
  },
  {
    label: "種別が分類できない台帳行",
    reason: "unknown_tool",
    reads: [1, 0],
    // 先行する部品も未知の道具を拒むため、組み立て役の防御を単独で検証する。
    setup: () => {
      vi.spyOn(resumeContent, "collectBasisStrips").mockReturnValueOnce({
        toolCallIds: [],
        unverifiable: false,
      });
      vi.spyOn(toolKinds, "agentRunToolKind").mockReturnValueOnce(undefined);
    },
  },
  {
    label: "承認済みで capability が消費済み、実行は pending",
    reason: "stop_and_show",
    reads: [1, 1],
    setup: ({ input, interactionState }) => {
      input.ledger[0] = {
        ...ledgerRow("call", "update_foreshadow"),
        capabilityState: "consumed",
      };
      interactionState.mockReturnValue("approved");
    },
  },
  {
    label: "fold の byte 上限超過",
    reason: "too_large",
    reads: [1, 1],
    setup: ({ input }) => {
      input.maxBytes = 1;
    },
  },
] satisfies {
  label: string;
  reason: Stop["reason"];
  reads: [number, number];
  setup: (state: ReturnType<typeof fixture>) => void;
}[])("$label", async ({ reason, reads, setup }) => {
  const state = fixture();
  setup(state);
  expect(await assembleBatchResume(state.deps, state.input)).toEqual({
    kind: "stop",
    reason,
    markHidden: reason === "blocked_hidden",
  });
  expect(state.deps.readCurrent).toHaveBeenCalledTimes(reads[0]);
  expect(state.deps.readInteractionStates).toHaveBeenCalledTimes(reads[1]);
});

it.each(["update_foreshadow", "ask_user", "run_app_command"])(
  "read 以外の %s は露出の版が変わっても結果を外さない",
  async (name) => {
    const { deps, input } = fixture();
    input.ledger[0] = ledgerRow("call", name);
    input.checkpoint.conversation[0].results = [
      saved("call", { exposure: [exposedEntry] }),
    ];
    expect(await assembleBatchResume(deps, input)).toEqual({
      kind: "stop",
      reason: "strip_on_non_read",
      markHidden: false,
    });
    expect(deps.readCurrent).toHaveBeenCalledTimes(1);
    expect(deps.readInteractionStates).not.toHaveBeenCalled();
  },
);

it.each([new ReadFailure("conflict"), new Error("AGENT_RUN_QUIESCING")])(
  "現在値の読みが投げた %s をそのまま伝播する",
  async (error) => {
    const { deps, input } = fixture();
    deps.readCurrent.mockRejectedValue(error);
    await expect(assembleBatchResume(deps, input)).rejects.toBe(error);
    expect(deps.readCurrent).toHaveBeenCalledTimes(1);
    expect(deps.readInteractionStates).not.toHaveBeenCalled();
  },
);

it.each(["update_foreshadow", "create_codex_entry", "update_codex_entry"])(
  "露出と basis が空なら現在値を読まず、承認待ちの %s を再開対象にする",
  async (name) => {
    const { deps, input, interactionState } = fixture();
    input.checkpoint.phase = "approval";
    input.checkpoint.conversation[0].results = [];
    input.ledger[0] = ledgerRow("call", name);
    interactionState.mockReturnValue("pending");

    expect(await assembleBatchResume(deps, input)).toMatchObject({
      kind: "ok",
      hasReissueCard: true,
      strippedToolCallIds: [],
      batch: {
        phase: "batch",
        turns: [{ toolUses: [{ id: "call", name }], results: [] }],
      },
    });
    expect(deps.readCurrent).not.toHaveBeenCalled();
    expect(deps.readInteractionStates).toHaveBeenCalledTimes(1);
    expect(interactionState).toHaveBeenCalledExactlyOnceWith("call");
  },
);

it.each([false, true])(
  "最後の応答に未完了の読み取りがあれば batch を返す（書き換えあり: %s）",
  async (withWrite) => {
    const { deps, input } = fixture();
    const [last] = input.checkpoint.conversation;
    last.results = [];
    if (withWrite) {
      last.toolUseIds.push("write");
      input.ledger.push(ledgerRow("write", "update_foreshadow"));
    }

    const assembled = await assembleBatchResume(deps, input);
    expect(assembled.kind).toBe("ok");
    if (assembled.kind !== "ok") throw new Error(assembled.reason);
    expect(assembled.hasReissueCard).toBe(false);
    expect(assembled.batch.phase).toBe("batch");
    expect(assembled.batch.turns[0].toolUses.map(({ id }) => id)).toEqual(
      withWrite ? ["call", "write"] : ["call"],
    );
    expect(assembled.batch.turns[0].results).toEqual(
      withWrite
        ? [
            {
              toolUseId: "write",
              content: "Error: 未実行",
              isError: true,
              summary: "未実行",
              tokensUsed: 0,
            },
          ]
        : [],
    );
  },
);

it.each([
  ["none", "committed", true, "update_foreshadow", "fixed"],
  ["approved", "committed", true, "update_foreshadow", "fixed"],
  ["none", "committed", false, "update_foreshadow", "saved"],
  ["approved", "committed", false, "update_foreshadow", "saved"],
  ["none", "pending", true, "update_foreshadow", "saved"],
  ["none", "pending", false, "update_foreshadow", "stop_and_show"],
  ["approved", "pending", false, "update_foreshadow", "stop_and_show"],
  ["none", "committed", true, "propose_scene_body", "stop_and_show"],
  ["none", "committed", undefined, "update_foreshadow", "malformed"],
] as const)(
  "履歴の %s／%s／isError=%s／%s は %s",
  async (interaction, executionState, isError, name, expected) => {
    const { deps, input, interactionState } = fixture();
    const result = { ...saved("earlier-call"), isError: isError === true };
    input.checkpoint.conversation[0].results = [];
    input.checkpoint.conversation.unshift({
      executionId: "earlier",
      text: "前の応答",
      thinkingBlocks: [],
      toolUseIds: [result.toolUseId],
      results: isError === undefined ? [] : [result],
    });
    input.ledger.push({
      ...ledgerRow(result.toolUseId, name, "earlier"),
      capabilityState:
        executionState === "committed" ? "consumed" : "awaiting_approval",
      executionState,
    });
    interactionState.mockImplementation((id) =>
      id === result.toolUseId ? interaction : "none",
    );

    const assembled = await assembleBatchResume(deps, input);
    if (expected === "stop_and_show" || expected === "malformed") {
      expect(assembled).toEqual({
        kind: "stop",
        reason: expected,
        markHidden: false,
      });
      return;
    }
    expect(assembled.kind).toBe("ok");
    if (assembled.kind !== "ok") throw new Error(assembled.reason);
    expect(assembled.batch.turns[0].results).toEqual([
      expected === "saved"
        ? result
        : {
            toolUseId: result.toolUseId,
            content: "実行済み",
            isError: false,
            summary: "実行済み",
            tokensUsed: 0,
          },
    ]);
  },
);

it.each([
  ["rejected", "update_foreshadow"],
  ["superseded", "update_foreshadow"],
  ["rejected", "create_codex_entry"],
  ["rejected", "update_codex_entry"],
] as const)(
  "%s／failed の %s は固定のエラー結果を返す",
  async (interaction, name) => {
    const { deps, input, interactionState } = fixture();
    input.checkpoint.conversation[0].results = [];
    input.ledger[0] = {
      ...ledgerRow("call", name),
      capabilityState: "awaiting_approval",
      executionState: "failed",
    };
    interactionState.mockReturnValue(interaction);
    const text = input.fixedTexts[`fixed_${interaction}`];
    expect(await assembleBatchResume(deps, input)).toMatchObject({
      kind: "ok",
      hasReissueCard: false,
      batch: {
        turns: [
          {
            results: [
              {
                toolUseId: "call",
                content: `Error: ${text}`,
                summary: text,
                isError: true,
                tokensUsed: 0,
              },
            ],
          },
        ],
      },
    });
  },
);

it.each(["create_codex_entry", "update_codex_entry"])(
  "%s の確定済み履歴は台帳に対応する受領通知だけを再生する",
  async (name) => {
    const { deps, input, interactionState } = fixture();
    const create = name === "create_codex_entry";
    input.checkpoint.phase = "awaiting_response";
    input.ledger[0] = {
      ...ledgerRow("call", name),
      canonicalArgs: create ? { name: " 甲 ", type: " 型 " } : { id: "entry" },
      capabilityState: "consumed",
      executionState: "committed",
    };
    interactionState.mockReturnValue("approved");
    const id = create
      ? "codex-entry:agent-tool:b7722fa71055a196dba72014afe2485e0556f16f31960dd0cf592bed2d9bf62e"
      : "entry";
    const content = create ? { id, name: "甲", type: "型" } : { id };
    const result = {
      toolUseId: "call",
      isError: false,
      tokensUsed: 7,
      exposure: [],
      content: JSON.stringify(content),
      summary: create
        ? "Created codex entry '甲' (型)"
        : "Updated codex entry entry",
    };
    const response = input.checkpoint.conversation[0];
    response.results = [result];
    await expect(assembleBatchResume(deps, input)).resolves.toMatchObject({
      kind: "ok",
      batch: { turns: [{ results: [{ content: result.content }] }] },
    });
    for (const change of [
      { content: JSON.stringify({ ...content, summary: "余分" }) },
      { content: JSON.stringify({ ...content, id: "別" }) },
      { content: JSON.stringify({ ...content, name: "別" }) },
      { summary: "余分" },
    ]) {
      response.results = [{ ...result, ...change }];
      await expect(assembleBatchResume(deps, input)).resolves.toMatchObject({
        kind: "stop",
        reason: "unverifiable_result",
      });
    }
  },
);

it.each([
  ["committed", "consumed", "fixed_executed"],
  ["pending", "issued", "fixed_unexecuted"],
] as const)(
  "承認後・結果保存前の %s は固定文を保存した次の再開で止まる",
  async (executionState, capabilityState, fixed) => {
    const { deps, input, interactionState } = fixture();
    input.checkpoint.conversation[0].results = [];
    input.ledger[0] = {
      ...ledgerRow("call", "update_codex_entry"),
      executionState,
      capabilityState,
    };
    interactionState.mockReturnValue("approved");
    const first = await assembleBatchResume(deps, input);
    if (first.kind !== "ok") throw new Error(first.reason);
    const checkpoint = buildAdoptedBatchCheckpoint(
      input.checkpoint,
      first.batch,
    )!;
    const [result] = checkpoint.conversation[0].results;
    expect(result.summary).toBe(input.fixedTexts[fixed]);
    expect(result).not.toHaveProperty("exposure");
    await expect(
      assembleBatchResume(deps, { ...input, checkpoint }),
    ).resolves.toMatchObject({
      kind: "stop",
      reason: "records_incomplete",
    });
  },
);

function deepFreeze(value: unknown): void {
  if (value !== null && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
}

it.each([false, true])(
  "全台帳を突き合わせる（履歴に停止理由: %s）",
  async (stopInHistory) => {
    const { deps, input, interactionState } = fixture();
    input.checkpoint.conversation.unshift({
      executionId: "earlier",
      text: "前の応答",
      thinkingBlocks: [],
      toolUseIds: ["earlier-call"],
      results: [saved("earlier-call", { basis: [], exposure: [exposedEntry] })],
    });
    const last = input.checkpoint.conversation[1];
    last.toolUseIds = ["call", "both", "kept", "rejected", "pending"];
    last.results.push(
      saved("both", { basis: [codexBasis], exposure: [exposedEntry] }),
      saved("kept", { basis: [], exposure: [] }),
    );
    input.ledger.push(
      ledgerRow("pending", "get_scene"),
      ledgerRow("earlier-call", "get_codex_entry", "earlier"),
      ledgerRow("kept", "get_codex_entry"),
      ledgerRow("rejected", "update_foreshadow"),
      ledgerRow("both", "get_codex_entry"),
    );
    deps.readCurrent.mockResolvedValue({
      kind: "ok",
      now,
      current: new Map([
        ["tree_node:scene", "2"],
        ["codex_entry:entry", "2"],
      ]),
    });
    interactionState.mockImplementation((id) => {
      if (stopInHistory && id === "earlier-call") return "cancelled";
      return id === "rejected" ? "rejected" : "none";
    });
    deepFreeze(input);

    const assembled = await assembleBatchResume(deps, input);
    expect(deps.readCurrent).toHaveBeenCalledExactlyOnceWith({
      projectId: input.projectId,
      exposure: {
        anchorSceneId: "scene",
        complete: true,
        items: ["earlier-call", "both"].map((toolCallId) => ({
          ...exposedEntry,
          source: "tool",
          toolCallId,
        })),
      },
      basis: [
        { sourceKind: "tree_node", sourceId: "scene" },
        { sourceKind: "codex_entry", sourceId: "entry" },
      ],
    });
    expect(deps.readInteractionStates).toHaveBeenCalledTimes(1);
    expect(deps.readCurrent).toHaveBeenCalledBefore(deps.readInteractionStates);
    expect(interactionState.mock.calls.flat()).toEqual(
      input.ledger.map(({ toolCallId }) => toolCallId),
    );
    if (stopInHistory) {
      expect(assembled).toEqual({
        kind: "stop",
        reason: "stop_and_show",
        markHidden: false,
      });
      return;
    }

    expect(assembled.kind).toBe("ok");
    if (assembled.kind !== "ok") throw new Error(assembled.reason);
    const { batch, strippedToolCallIds } = assembled;
    expect(strippedToolCallIds).toEqual(["earlier-call", "both", "call"]);
    expect(batch.turns[0].results).toEqual([
      {
        toolUseId: "earlier-call",
        content: `Error: ${input.fixedTexts.stripped}`,
        isError: true,
        summary: input.fixedTexts.stripped,
        tokensUsed: 0,
      },
    ]);
    expect(batch.turns[1].results).toEqual([
      saved("kept"),
      {
        toolUseId: "rejected",
        content: `Error: ${input.fixedTexts.fixed_rejected}`,
        isError: true,
        summary: input.fixedTexts.fixed_rejected,
        tokensUsed: 0,
      },
    ]);
    expect(
      isAgentRunResumeResponse("agent_run_resume", {
        status: "claimed",
        runId: "run",
        version: 2,
        bundle: {
          userMessage: input.checkpoint.origin.user,
          assistantMessage: input.checkpoint.origin.assistant,
          turn: input.checkpoint.turn,
          batch,
        },
      }),
    ).toBe(true);

    // renderer の module 解決は Vitest に任せる（Electron の tsc は NodeNext）。
    const rendererModule = "../../src/features/chat/agent/agentLoopResume.ts";
    const { rebuildAgentLoopResume } = await import(rendererModule);
    const { resume } = rebuildAgentLoopResume({
      ...batch,
      currentLimits: batch.savedLimits,
      callLimitMessage: "",
      tokenBudgetMessage: "",
    });
    expect([...resume.batch!.done.keys()]).toEqual(["kept", "rejected"]);
  },
);

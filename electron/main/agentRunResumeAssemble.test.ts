import { afterEach, expect, it, vi } from "vitest";
import { AGENT_RUN_FIXED_TEXT_LOCALES as locales } from "../shared/agentRunFixedTextLocales.js";
import { deriveCheckpointByteCap } from "../shared/agentRunLimits.js";
import { createResumeFixture } from "../test-fixtures/codexCreateResume.js";
import { buildAgentRunCutCheckpoint } from "./agentRunCheckpoint.js";
import { buildAgentRunAdoptBatch } from "./agentRunAdoptBatch.js";
import * as resumeJudge from "../shared/agentRunResumeJudge.js";
import { isAgentRunResumeResponse } from "../shared/agentRunResumeWire.js";
import { buildSceneTimeIndex } from "../shared/readDomain/features/codex/context/sceneTimeIndex.js";
import { ReadFailure } from "./agentRunInterrupted.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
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
    canonicalArgs: {
      id: name === "get_codex_entry" ? "entry" : "scene",
      ...(name === "get_character_timeline" && { codexId: " entry " }),
      ...(name === "get_event_detail" && { eventId: "e" }),
      ...(name === "search_scenes" && { query: "q" }),
      parts: ["概要"],
    },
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
): Extract<SavedResult, { content: string }> {
  return {
    toolUseId,
    content:
      fields.basis?.[0]?.sourceKind === "tree_node"
        ? '{"id":"scene","content":"場面"}'
        : '{"id":"entry","body":"保存済みの本文","details":[],"children":[]}',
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
      vi.spyOn(toolKinds, "agentRunToolKind").mockReturnValue(undefined);
    },
  },
  {
    label: "承認済みで capability が消費済み、実行は pending",
    reason: "stop_and_show",
    reads: [1, 1],
    setup: ({ input, interactionState }) => {
      input.checkpoint.injection = { items: [exposedEntry], unrecorded: false };
      input.checkpoint.conversation[0].results = [saved("call")];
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
  "read 以外の %s の非空露出は、現在版を読まず結果ごと拒む",
  async (name) => {
    const { deps, input } = fixture();
    input.ledger[0] = ledgerRow("call", name);
    input.checkpoint.conversation[0].results = [
      saved("call", { exposure: [exposedEntry] }),
    ];
    expect(await assembleBatchResume(deps, input)).toEqual({
      kind: "stop",
      reason: "records_incomplete",
      markHidden: false,
    });
    expect(deps.readCurrent).not.toHaveBeenCalled();
    expect(deps.readInteractionStates).not.toHaveBeenCalled();
  },
);

it.each([
  ["create_codex_entry", { exposure: [], basis: [codexBasis] }],
  ["update_foreshadow", { basis: [codexBasis] }],
  ["get_scene", { exposure: [exposedEntry] }],
] as const)(
  "%s が出さない欄を可視性判定の入力にしない",
  async (name, fields) => {
    const { input, deps } = fixture();
    input.ledger[0] = ledgerRow("call", name);
    input.checkpoint.conversation[0].results = [saved("call", fields)];
    await expect(assembleBatchResume(deps, input)).resolves.toEqual({
      kind: "stop",
      reason: "records_incomplete",
      markHidden: false,
    });
    expect(deps.readCurrent).not.toHaveBeenCalled();
  },
);

it.each(["孤立結果", "別応答の結果", "台帳重複", "別応答の同一 ID"])(
  "%s を可視性判定の入力にしない",
  async (which) => {
    const { input, deps } = fixture();
    const [response] = input.checkpoint.conversation;
    input.ledger[0] = ledgerRow("call", "get_codex_entry");
    response.results = [saved("call", { exposure: [exposedEntry] })];
    if (which === "孤立結果" || which === "別応答の結果") {
      response.results.push(saved("other", { exposure: [exposedEntry] }));
      if (which === "別応答の結果") {
        input.ledger.push(ledgerRow("other", "get_codex_entry", "earlier"));
        input.checkpoint.conversation.unshift({
          ...response,
          executionId: "earlier",
          toolUseIds: ["other"],
          results: [saved("other", { exposure: [] })],
        });
        input.checkpoint.counters.totalCalls++;
      }
    } else if (which === "台帳重複") {
      input.ledger.push(input.ledger[0]);
    } else {
      input.ledger.push(ledgerRow("call", "get_codex_entry", "earlier"));
      input.checkpoint.conversation.unshift({
        ...response,
        executionId: "earlier",
      });
      input.checkpoint.counters.totalCalls++;
    }
    await expect(assembleBatchResume(deps, input)).resolves.toMatchObject({
      kind: "stop",
      markHidden: false,
    });
    expect(deps.readCurrent).not.toHaveBeenCalled();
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

it("露出と basis が空なら現在値を読まず、承認待ちの道具を再開対象にする", async () => {
  const { deps, input, interactionState } = fixture();
  input.checkpoint.phase = "approval";
  input.checkpoint.conversation[0].results = [];
  input.ledger[0] = ledgerRow("call", "update_foreshadow");
  interactionState.mockReturnValue("pending");

  expect(await assembleBatchResume(deps, input)).toMatchObject({
    kind: "ok",
    hasReissueCard: true,
    strippedToolCallIds: [],
    batch: {
      phase: "batch",
      turns: [{ toolUses: [{ id: "call" }], results: [] }],
    },
  });
  expect(deps.readCurrent).not.toHaveBeenCalled();
  expect(deps.readInteractionStates).toHaveBeenCalledTimes(1);
  expect(interactionState).toHaveBeenCalledExactlyOnceWith("call");
});

it.each(["list_events", "get_event_detail", "get_character_timeline"])(
  "%s の後の承認待ち: 読みを固定文にして承認カードを再提示し、後から hidden なら停止",
  async (name) => {
    const { deps, input, interactionState } = fixture();
    input.checkpoint.phase = "approval";
    input.checkpoint.counters.totalCalls = 2;
    input.checkpoint.conversation[0].results = [];
    input.checkpoint.conversation.unshift({
      executionId: "earlier",
      text: "前の応答",
      thinkingBlocks: [],
      toolUseIds: ["chronicle"],
      results: [
        {
          ...saved("chronicle", { exposure: [exposedEntry] }),
          content:
            name === "list_events"
              ? '{"events":[{"primaryCharacter":"A"}]}'
              : name === "get_event_detail"
                ? '{"id":"e","primaryCharacter":null,"location":null,"participants":[{"codexId":"entry"}]}'
                : '{"character":"A","events":[]}',
        },
      ],
    });
    input.ledger[0] = ledgerRow("call", "update_event");
    input.ledger.unshift(ledgerRow("chronicle", name, "earlier"));
    deps.readCurrent.mockResolvedValueOnce({
      kind: "ok",
      now: {
        ...now,
        entries: [{ ...entryNow, version: exposedEntry.entryVersion }],
      },
      current: new Map(),
    });
    interactionState.mockImplementation((id) =>
      id === "call" ? "pending" : "none",
    );
    const assembled = await assembleBatchResume(deps, input);
    if (assembled.kind === "stop") throw new Error(assembled.reason);
    expect(assembled).toMatchObject({
      kind: "ok",
      hasReissueCard: true,
      reissueCardToolCallId: "call",
      strippedToolCallIds: ["chronicle"],
      batch: {
        turns: [
          {
            results: [
              {
                toolUseId: "chronicle",
                content: `Error: ${input.fixedTexts.stripped}`,
              },
            ],
          },
          { results: [] },
        ],
      },
    });
    deps.readCurrent.mockResolvedValue({
      kind: "ok",
      now: { ...now, entries: [{ ...entryNow, contextMode: "hidden" }] },
      current: new Map(),
    });
    expect(await assembleBatchResume(deps, input)).toEqual({
      kind: "stop",
      reason: "blocked_hidden",
      markHidden: true,
    });
  },
);

it.each([
  "list_events",
  "get_event_detail",
  "get_character_timeline",
  "search_codex",
  "search_snippets",
])(
  "%s の完了履歴は basis なしで固定文、ありなら現在値を読む前に停止",
  async (name) => {
    const { deps, input } = fixture();
    input.checkpoint.phase = "awaiting_response";
    input.ledger[0] = ledgerRow("call", name);
    const response = input.checkpoint.conversation[0];
    const content =
      name === "list_events"
        ? '{"events":[]}'
        : name === "get_event_detail"
          ? '{"id":"e","primaryCharacter":null,"location":null,"participants":[]}'
          : name === "get_character_timeline"
            ? "Character not found"
            : "[]";
    response.results = [{ ...saved("call", { exposure: [] }), content }];
    await expect(assembleBatchResume(deps, input)).resolves.toMatchObject({
      kind: "ok",
      batch: {
        turns: [
          {
            results: [
              {
                content: `Error: ${input.fixedTexts.stripped}`,
                summary: input.fixedTexts.stripped,
              },
            ],
          },
        ],
      },
    });
    deps.readInteractionStates.mockClear();
    for (const basis of [[], [codexBasis]]) {
      response.results = [
        { ...saved("call", { exposure: [], basis }), content },
      ];
      await expect(assembleBatchResume(deps, input)).resolves.toEqual({
        kind: "stop",
        reason: "records_incomplete",
        markHidden: false,
      });
      expect(deps.readCurrent).not.toHaveBeenCalled();
      expect(deps.readInteractionStates).not.toHaveBeenCalled();
    }
  },
);

it.each([
  "list_chapters",
  "get_chapter_summaries",
  "search_scenes",
  "get_scene",
  "get_codex_entry",
])(
  "%s が作る版の根拠なら現在版の一致を条件に履歴を再利用する",
  async (name) => {
    const { deps, input } = fixture();
    const basis = name === "get_codex_entry" ? codexBasis : sceneBasis;
    input.ledger = [ledgerRow("call", name)];
    input.checkpoint.phase = "awaiting_response";
    const content =
      name === "get_codex_entry"
        ? '{"id":"entry","children":[],"details":[]}'
        : name === "get_scene"
          ? '{"id":"scene"}'
          : '[{"id":"scene","scenes":[]}]';
    input.checkpoint.conversation[0].results = [
      {
        ...saved("call", {
          basis: [basis],
          ...(name === "get_codex_entry" ? { exposure: [exposedEntry] } : {}),
        }),
        content,
      },
    ];
    for (const version of ["1", "2"]) {
      deps.readCurrent.mockResolvedValueOnce({
        kind: "ok",
        now: { ...now, entries: [{ ...entryNow, version: Number(version) }] },
        current: new Map([[`${basis.sourceKind}:${basis.sourceId}`, version]]),
      });
      await expect(assembleBatchResume(deps, input)).resolves.toMatchObject({
        kind: "ok",
        batch: {
          turns: [
            {
              results: [
                {
                  content:
                    version === basis.version
                      ? content
                      : `Error: ${input.fixedTexts.stripped}`,
                },
              ],
            },
          ],
        },
      });
    }
  },
);

it.each([
  ["get_codex_entry", { basis: [codexBasis], exposure: [] }],
  [
    "get_codex_entry",
    { basis: [codexBasis], exposure: [{ ...exposedEntry, entryId: "other" }] },
  ],
  [
    "get_codex_entry",
    {
      basis: [codexBasis, { ...codexBasis, sourceId: "child" }],
      exposure: [exposedEntry],
    },
  ],
  ["get_scene", { basis: [] }],
  ["get_scene", { basis: [codexBasis] }],
  ["get_scene", { basis: [sceneBasis, sceneBasis] }],
  ["get_scene", { basis: [{ ...sceneBasis, sourceId: "other" }] }],
  ["get_codex_entry", { basis: [{ ...codexBasis, sourceId: "other" }] }],
  [
    "get_codex_entry",
    { basis: [{ ...codexBasis, sourceKind: "codex_detail_value" }] },
  ],
  ["get_codex_entry", { basis: [sceneBasis] }],
  ["get_scene", { basis: [sceneBasis], isError: true }],
  ["get_scene", { contentOmitted: true }],
  ["get_scene", { content: undefined }],
] as const)("%s が生成しない欄 %j を集計しない", async (name, fields) => {
  const { deps, input } = fixture();
  input.ledger[0] = ledgerRow("call", name);
  Object.assign(
    input.checkpoint.conversation[0].results[0],
    { exposure: [] },
    fields,
  );
  await expect(assembleBatchResume(deps, input)).resolves.toEqual({
    kind: "stop",
    reason: "records_incomplete",
    markHidden: false,
  });
  expect(deps.readCurrent).not.toHaveBeenCalled();
});

it("他の結果と注入の露出で、詳細自身が記録しなかった子を補わない", async () => {
  const { input, deps } = fixture();
  const child = { ...exposedEntry, entryId: "child" };
  input.checkpoint.injection = { items: [child], unrecorded: false };
  const [response] = input.checkpoint.conversation;
  response.toolUseIds.push("second");
  input.ledger = [
    ledgerRow("call", "get_codex_entry"),
    {
      ...ledgerRow("second", "get_character_timeline"),
      canonicalArgs: { codexId: "child" },
    },
  ];
  input.checkpoint.counters.totalCalls = 2;
  response.results = [
    {
      ...saved("call", {
        basis: [codexBasis, { ...codexBasis, sourceId: "child" }],
        exposure: [exposedEntry],
      }),
      content: '{"id":"entry","children":[{"id":"child"}],"details":[]}',
    },
    {
      ...saved("second", { exposure: [child] }),
      content: '{"character":"C","events":[]}',
    },
  ];
  await expect(assembleBatchResume(deps, input)).resolves.toEqual({
    kind: "stop",
    reason: "records_incomplete",
    markHidden: false,
  });
  expect(deps.readCurrent).not.toHaveBeenCalled();
});

it.each([false, true])(
  "解除 Phase が外れた項目は同じ版でも再送しない（露出あり: %s）",
  async (recorded) => {
    const { deps, input } = fixture();
    input.checkpoint.phase = "awaiting_response";
    input.ledger = [ledgerRow("call", "get_codex_entry")];
    input.checkpoint.conversation[0].results = [
      saved("call", {
        basis: [codexBasis],
        exposure: recorded
          ? [
              {
                ...exposedEntry,
                released: true,
                appliedPhases: [{ phaseId: "release", phaseVersion: 1 }],
              },
            ]
          : [],
      }),
    ];
    deps.readCurrent.mockResolvedValue({
      kind: "ok",
      now: {
        ...now,
        entries: [{ ...entryNow, version: 1, contextMode: "hidden" }],
      },
      current: new Map([["codex_entry:entry", "1"]]),
    });
    await expect(assembleBatchResume(deps, input)).resolves.toEqual({
      kind: "stop",
      reason: recorded ? "blocked_hidden" : "records_incomplete",
      markHidden: recorded,
    });
    expect(deps.readCurrent).toHaveBeenCalledTimes(recorded ? 1 : 0);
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

it.each(["rejected", "superseded"] as const)(
  "%s／failed の書き込みは固定のエラー結果を返す",
  async (interaction) => {
    const { deps, input, interactionState } = fixture();
    input.checkpoint.conversation[0].results = [];
    input.ledger[0] = {
      ...ledgerRow("call", "update_foreshadow"),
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

const createdId =
  "codex-entry:agent-tool:b7722fa71055a196dba72014afe2485e0556f16f31960dd0cf592bed2d9bf62e";
const name = 'N"\nX';
const type = "T";
const receipt = {
  toolUseId: "call",
  content: JSON.stringify({ id: createdId, name, type }),
  summary: `Created codex entry '${name}' (${type})`,
  tokensUsed: 7,
  isError: false,
};
const adoptedJa = {
  ...receipt,
  content: locales.ja.alreadyExecuted,
  summary: locales.ja.alreadyExecuted,
  tokensUsed: 0,
};

for (const history of [false, true]) {
  it.each([
    ["受領", receipt, "approved", true],
    ["旧式の確定", receipt, "none", true],
    ["出所不明の日訳", adoptedJa, "approved", false],
    ["確定 action のない日訳", adoptedJa, "none", false],
    [
      "別 ID",
      { ...receipt, content: JSON.stringify({ id: "other", name, type }) },
      "approved",
      false,
    ],
    [
      "キー順",
      { ...receipt, content: JSON.stringify({ name, id: createdId, type }) },
      "approved",
      false,
    ],
    [
      "余分なキー",
      {
        ...receipt,
        content: JSON.stringify({ id: createdId, name, type, other: 1 }),
      },
      "approved",
      false,
    ],
    ["別要約", { ...receipt, summary: "other" }, "approved", false],
    [
      "切り詰め",
      { ...receipt, content: receipt.content.slice(0, -1) },
      "approved",
      false,
    ],
    ["露出", { ...receipt, exposure: [exposedEntry] }, "approved", false],
    ["空の basis", { ...receipt, basis: [] }, "approved", false],
    ["負の計数", { ...receipt, tokensUsed: -1 }, "approved", false],
    ["固定結果の計数", { ...adoptedJa, tokensUsed: 1 }, "approved", false],
    [
      "混在訳",
      { ...adoptedJa, summary: locales.en.alreadyExecuted },
      "approved",
      false,
    ],
    ["エラー", { ...adoptedJa, isError: true }, "approved", false],
  ] as const)(
    `作成（履歴=${history}）: %s`,
    async (_label, value, interaction, accept) => {
      const { deps, input, interactionState } = fixture();
      input.ledger[0] = {
        ...ledgerRow("call", "create_codex_entry"),
        canonicalArgs: { name: ` ${name} `, type: ` ${type} ` },
        capabilityState: "consumed",
        executionState: "committed",
      };
      input.checkpoint.phase = history ? "awaiting_response" : "batch";
      input.checkpoint.conversation[0].results = [{ exposure: [], ...value }];
      input.fixedTexts.fixed_executed = locales.en.alreadyExecuted;
      interactionState.mockReturnValue(interaction);
      const result = await assembleBatchResume(deps, input);
      if (!accept) return expect(result.kind).toBe("stop");
      if (result.kind !== "ok") throw new Error(result.reason);
      expect(result.batch.turns[0].results).toStrictEqual([
        history || interaction === "none"
          ? value
          : {
              ...adoptedJa,
              content: locales.en.alreadyExecuted,
              summary: locales.en.alreadyExecuted,
            },
      ]);
    },
  );
}

it.each(["N\uFFFD", "N\uD800"])(
  "作成時の toWellFormed 後も台帳と全文一致する場合だけ採用する：%j",
  async (name) => {
    const f = createResumeFixture("project", "assistant");
    f.response("latest", [
      { id: "call", name: "create_codex_entry", input: { name, type } },
      {
        id: "card",
        name: "update_foreshadow",
        input: { id: "f", title: "F", baseVersion: 1 },
      },
    ]);
    f.interaction("call", "approved");
    f.commit("call");
    f.cut({
      kind: "tool_result",
      ...receipt,
      content: JSON.stringify({ id: createdId, name, type }),
      summary: `Created codex entry '${name}' (${type})`,
      exposure: [],
    });
    f.interaction("card", "pending");
    const resume = f.resume("ja", 4);
    if (name.isWellFormed())
      await expect(resume).resolves.toMatchObject({
        turns: [{ results: [adoptedJa] }],
      });
    else await expect(resume).rejects.toThrow("候補なし");
  },
);

it.each([0, 1])(
  "保存上限ちょうどと 1 byte 超を区別し、脱落した露出を補わない：+%i",
  async (extra) => {
    const { input, deps, interactionState } = fixture();
    input.ledger[0] = {
      ...ledgerRow("call", "create_codex_entry"),
      canonicalArgs: { name, type },
      capabilityState: "consumed",
      executionState: "committed",
    };
    const checkpoint = { ...input.checkpoint, phase: "batch" as const };
    const [response] = checkpoint.conversation;
    response.results = [{ ...receipt, exposure: [] }];
    const cap = deriveCheckpointByteCap(checkpoint.limits.tokenBudget);
    response.text += "x".repeat(
      cap - Buffer.byteLength(JSON.stringify(checkpoint)) + extra,
    );
    response.results = [];
    const next = buildAgentRunCutCheckpoint(
      checkpoint,
      buildAgentRunAdoptBatch(checkpoint, input.ledger),
      { kind: "tool_result", ...receipt, exposure: [] },
    );
    if (!next || typeof next === "string") throw new Error("保存できません");
    interactionState.mockReturnValue("approved");
    const assembled = await assembleBatchResume(deps, {
      ...input,
      checkpoint: next.checkpoint,
      maxBytes: cap * 2,
    });
    if (extra) {
      expect(next.checkpoint.conversation[0].results[0]).not.toHaveProperty(
        "exposure",
      );
      expect(assembled).toMatchObject({
        kind: "stop",
        reason: "records_incomplete",
      });
    } else {
      expect(next.checkpoint.conversation[0].results[0]).toStrictEqual({
        ...receipt,
        exposure: [],
      });
      expect(assembled.kind).toBe("ok");
    }
  },
);

it.each(["台帳の重複", "別応答の同一 call", "execution の重複", "未消費"])(
  "曖昧または未確定の作成を固定文で覆わない：%s",
  async (condition) => {
    const { input, deps, interactionState } = fixture();
    const row: AgentRunLedgerEntry = {
      ...ledgerRow("call", "create_codex_entry"),
      canonicalArgs: { name, type },
      capabilityState: condition === "未消費" ? "issued" : "consumed",
      executionState: "committed",
    };
    input.ledger = [row];
    const [response] = input.checkpoint.conversation;
    response.results = [{ ...receipt, exposure: [] }];
    interactionState.mockReturnValue("approved");
    if (condition === "台帳の重複") input.ledger.push(row);
    if (condition === "別応答の同一 call" || condition === "execution の重複") {
      const executionId =
        condition === "execution の重複" ? row.executionId : "earlier";
      const toolCallId =
        condition === "execution の重複" ? "another" : row.toolCallId;
      input.ledger.unshift({ ...row, executionId, toolCallId });
      input.checkpoint.conversation.unshift({
        ...response,
        executionId,
        toolUseIds: [toolCallId],
        results: [{ ...adoptedJa, toolUseId: toolCallId, exposure: [] }],
      });
      input.checkpoint.counters.totalCalls = 2;
    }
    await expect(assembleBatchResume(deps, input)).resolves.toMatchObject({
      kind: "stop",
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
      results: [
        saved("earlier-call", {
          basis: [codexBasis],
          exposure: [exposedEntry],
        }),
      ],
    });
    const last = input.checkpoint.conversation[1];
    last.toolUseIds = ["call", "both", "kept", "rejected", "pending"];
    last.results.push(
      saved("both", { basis: [codexBasis], exposure: [exposedEntry] }),
      saved("kept", {
        basis: [{ ...codexBasis, version: "2" }],
        exposure: [{ ...exposedEntry, entryVersion: 2 }],
      }),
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
        items: ["earlier-call", "both", "kept"].map((toolCallId) => ({
          ...exposedEntry,
          entryVersion: toolCallId === "kept" ? 2 : 1,
          source: "tool",
          toolCallId,
        })),
      },
      basis: [
        { sourceKind: "codex_entry", sourceId: "entry" },
        { sourceKind: "tree_node", sourceId: "scene" },
        { sourceKind: "codex_entry", sourceId: "entry" },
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

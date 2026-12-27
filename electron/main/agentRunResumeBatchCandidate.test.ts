import { expect, it, vi } from "vitest";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { deriveCheckpointByteCap } from "../shared/agentRunLimits.js";
import { isAgentRunResumeResponse } from "../shared/agentRunResumeWire.js";
import { buildInitialAgentRunCheckpoint } from "./agentRunCheckpoint.js";
import { ReadFailure, type Reader } from "./agentRunInterrupted.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import type { buildAdoptedBatchCheckpoint } from "./agentRunResumeAdopted.js";
import {
  isSameBatchCandidate,
  readBatchResumeBeforeClaim,
  readBatchResumeCandidate,
  recheckResumeSend,
} from "./agentRunResumeBatchCandidate.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";

type Request = Parameters<typeof readBatchResumeCandidate>[1];
type View = Parameters<typeof readBatchResumeCandidate>[2];
type Backend = Parameters<typeof readBatchResumeCandidate>[3];
type Candidate = Parameters<typeof isSameBatchCandidate>[0];

const request = {
  projectId: "project",
  chatSessionId: "chat",
  runId: "run",
  fixedTexts: AGENT_RUN_FIXED_TEXT_LOCALES.ja,
} satisfies Request;

function fixture() {
  const initial = buildInitialAgentRunCheckpoint({
    userMessageId: "user",
    userMessage: "作者の依頼",
    assistantMessageId: "assistant",
    w0: {
      userCreatedAt: "2026-12-04T01:00:00.000Z",
      assistantCreatedAt: "2026-12-04T01:00:00.001Z",
      turn: {
        activeSceneId: null,
        effectiveSceneId: null,
        mentionedSceneIds: [],
        mentionedCodexIds: [],
        commandInstruction: null,
      },
      limits: { tokenBudget: 1_000, maxToolCalls: 12, maxUserQuestions: 3 },
    },
  })!;
  const ledgerEntry: AgentRunLedgerEntry = {
    toolCallId: "call",
    name: "get_scene",
    canonicalArgs: { sceneId: "scene" },
    argsDigest: "args-digest",
    executionId: "execution",
    chatMessageId: "assistant",
    mainOwnedProvenanceId: "",
    model: "model",
    capabilityState: "not_issued",
    executionState: "pending",
  };
  const checkpoint: Parameters<typeof buildAdoptedBatchCheckpoint>[0] = {
    ...initial.checkpoint,
    phase: "batch",
    injection: { items: [], unrecorded: false },
    conversation: [
      {
        executionId: ledgerEntry.executionId,
        text: "応答",
        thinkingBlocks: [],
        toolUseIds: [ledgerEntry.toolCallId],
        results: [],
      },
    ],
  };
  const view: View = {
    runId: request.runId,
    projectId: request.projectId,
    chatSessionId: request.chatSessionId,
    version: 4,
    status: "interrupted",
    route: "legacy",
    turnId: "old-operation",
    ownedByCaller: true,
    originUserMessageId: "user",
    originAssistantMessageId: "assistant",
    resumable: true,
    notResumableReason: null,
    interruptReason: "app_shutdown",
    resumeBlockDetail: null,
    finalizingTargetStatus: null,
    finalizingTargetReason: null,
    checkpointStep: 2,
    checkpointBytes: 500,
    ledgerEntryCount: 1,
    waitingFor: null,
    pendingId: null,
    pendingVersion: null,
  };
  const persistence = {
    userMessageComplete: false,
    assistantMessageComplete: false,
    assistantContentPresent: false,
    assistantPartial: false,
  };
  const state = {
    checkpoint,
    ledger: [ledgerEntry] as unknown[],
    digest: undefined as string | undefined,
  };
  const check = vi.fn();
  const read = vi.fn<Reader["read"]>(async (start) => {
    check();
    try {
      const parsed: unknown = JSON.parse(await start());
      return parsed;
    } finally {
      check();
    }
  });
  const native = vi.fn<Reader["native"]>((method) =>
    read(async () => {
      if (method === "agentRunReadTurnPersistence")
        return JSON.stringify(persistence);
      if (method !== "agentRunReadResumeState")
        throw new Error("unexpected read");
      return JSON.stringify({
        ...view,
        checkpoint: state.checkpoint,
        ledger: state.ledger,
        checkpointDigest:
          state.digest ?? sha256Hex(canonicalJson(state.checkpoint)),
      });
    }),
  );
  const writes = {
    claim: vi.fn(),
    markHidden: vi.fn(),
    interruptClaim: vi.fn(),
    adoptResume: vi.fn(),
  };
  const identity = { senderId: 7 };
  const reader = {
    check,
    read,
    native,
    port: writes,
    context: { callerIdentity: identity },
  } as unknown as Reader;
  const dbExecute = vi
    .fn<Backend["dbExecute"]>()
    .mockResolvedValue('{"rows":[]}');
  const agentRunReadInteractions = vi
    .fn<NonNullable<Backend["agentRunReadInteractions"]>>()
    .mockResolvedValue("[]");
  const backend = { dbExecute, agentRunReadInteractions };
  const candidate = (input: Request = request) =>
    readBatchResumeCandidate(reader, input, view, backend);
  const expectReads = (
    nativeCount: number,
    dbCount = 0,
    interactionCount = 0,
  ) => {
    expect(native.mock.calls.map(([method]) => method)).toEqual(
      ["agentRunReadTurnPersistence", "agentRunReadResumeState"].slice(
        0,
        nativeCount,
      ),
    );
    expect(read).toHaveBeenCalledTimes(
      nativeCount + dbCount + interactionCount,
    );
    expect(dbExecute).toHaveBeenCalledTimes(dbCount);
    expect(agentRunReadInteractions).toHaveBeenCalledTimes(interactionCount);
    for (const write of Object.values(writes))
      expect(write).not.toHaveBeenCalled();
  };
  return {
    candidate,
    expectReads,
    check,
    view,
    persistence,
    state,
    backend,
    ledgerEntry,
    identity,
  };
}

it("台帳と応答から wire 検証を通る候補を組み立てる", async () => {
  const f = fixture();
  const candidate = await f.candidate();
  expect(candidate).toMatchObject({
    kind: "candidate",
    adopted: {
      ...f.state.checkpoint,
      // 到着待ちの印（awaiting）は claim の時に main が足す。候補の段階では付けない。
      injection: { items: [], unrecorded: false },
    },
    ledger: [f.ledgerEntry],
    step: f.view.checkpointStep,
    digest: sha256Hex(canonicalJson(f.state.checkpoint)),
    batch: { turns: [{ toolUses: [{ id: f.ledgerEntry.toolCallId }] }] },
    strippedToolCallIds: [],
  });
  if (candidate.kind !== "candidate") throw new Error("expected candidate");
  expect(candidate).not.toHaveProperty("checkpoint");
  const { origin, turn } = candidate.adopted;
  expect(
    isAgentRunResumeResponse("agent_run_resume", {
      status: "claimed",
      runId: f.view.runId,
      version: f.view.version + 1,
      bundle: {
        userMessage: origin.user,
        assistantMessage: origin.assistant,
        turn,
        batch: candidate.batch,
      },
    }),
  ).toBe(true);
  expect(f.backend.agentRunReadInteractions).toHaveBeenCalledExactlyOnceWith({
    projectId: request.projectId,
    chatSessionId: request.chatSessionId,
    runId: request.runId,
  });
  f.expectReads(2, 0, 1);
});

it("fixedTexts がなければ読みもチェックも始めない", async () => {
  const f = fixture();
  const { projectId, chatSessionId, runId } = request;
  await expect(
    f.candidate({ projectId, chatSessionId, runId }),
  ).resolves.toEqual({
    kind: "stop",
    reason: "missing_fixed_texts",
    markHidden: false,
  });
  f.expectReads(0);
  expect(f.check).not.toHaveBeenCalled();
});

it("承認の却下を読み、正規の固定文で結果を組み立てる", async () => {
  const f = fixture();
  f.view.waitingFor = "approval";
  f.state.checkpoint.phase = "approval";
  f.state.ledger[0] = { ...f.ledgerEntry, name: "update_foreshadow" };
  f.backend.agentRunReadInteractions.mockResolvedValueOnce(
    JSON.stringify([
      {
        interactionId: "approval",
        toolCallId: f.ledgerEntry.toolCallId,
        kind: "approval",
        status: "resolved",
        resolution: "rejected",
        version: 1,
      },
    ]),
  );
  await expect(f.candidate()).resolves.toMatchObject({
    kind: "candidate",
    batch: { turns: [{ results: [{ summary: request.fixedTexts.rejected }] }] },
    adopted: {
      phase: "batch",
      conversation: [{ results: [{ summary: request.fixedTexts.rejected }] }],
    },
  });
  f.expectReads(2, 0, 1);
});

it.each([
  { count: 0, id: "approval", version: 1, accepted: false },
  { count: 1, id: "approval", version: 1, accepted: true },
  { count: 2, id: "approval", version: 1, accepted: false },
  { count: 1, id: null, version: 1, accepted: false },
  { count: 1, id: "approval", version: null, accepted: false },
])(
  "承認待ちの claim 前判定はカード $count 件と pending ($id, $version) を確認する",
  async ({ count, id, version, accepted }) => {
    const f = fixture();
    Object.assign(f.view, {
      waitingFor: "approval",
      pendingId: id,
      pendingVersion: version,
    });
    f.state.checkpoint.phase = "approval";
    const first = { ...f.ledgerEntry, name: "update_foreshadow" };
    const second = { ...first, toolCallId: "second" };
    if (count === 2)
      f.state.checkpoint.conversation[0]!.toolUseIds.push(second.toolCallId);
    const ledger = count === 2 ? [first, second] : [first];
    f.state.ledger = ledger;
    f.view.ledgerEntryCount = ledger.length;
    f.backend.agentRunReadInteractions.mockResolvedValueOnce(
      JSON.stringify(
        ledger.slice(0, count).map(({ toolCallId }, index) => ({
          interactionId: index === 0 ? "approval" : "another-approval",
          toolCallId,
          kind: "approval",
          status: "pending",
          resolution: null,
          version: 1,
        })),
      ),
    );
    await expect(
      readBatchResumeBeforeClaim(f.view, f.candidate),
    ).resolves.toMatchObject(
      accepted
        ? { kind: "candidate", reissueCardToolCallId: first.toolCallId }
        : { kind: "stop", reason: "pending" },
    );
  },
);

it.each([
  { contextMode: "mentioned", version: 1, hasBasis: true, outcome: "keep" },
  { contextMode: "mentioned", version: 2, hasBasis: true, outcome: "strip" },
  { contextMode: "mentioned", version: 1, hasBasis: false, outcome: "strip" },
  { contextMode: "hidden", version: 2, hasBasis: false, outcome: "block" },
])(
  "承認待ちの手前の search_codex を照合する (版 $version、basis $hasBasis → $outcome)",
  async ({ contextMode, version, hasBasis, outcome }) => {
    const f = fixture();
    Object.assign(f.view, {
      waitingFor: "approval",
      pendingId: "approval",
      pendingVersion: 1,
      ledgerEntryCount: 2,
    });
    const approval = { ...f.ledgerEntry, name: "update_foreshadow" };
    const search = {
      ...f.ledgerEntry,
      name: "search_codex",
      toolCallId: "search",
      executionId: "earlier",
      canonicalArgs: { query: "テスト" },
    };
    f.state.ledger = [search, approval];
    f.state.checkpoint.phase = "approval";
    f.state.checkpoint.counters.totalCalls = 1;
    f.state.checkpoint.turn.effectiveSceneId = "scene";
    if (outcome === "strip" && hasBasis) exposeEntry(f);
    const saved = {
      toolUseId: search.toolCallId,
      content: "テストの結果",
      summary: "1 件",
      tokensUsed: 1,
      isError: false,
    };
    f.state.checkpoint.conversation.unshift({
      executionId: search.executionId,
      text: "",
      thinkingBlocks: [],
      toolUseIds: [search.toolCallId],
      results: [
        {
          ...saved,
          // basis の strip と露出の strip を分けるための合成の欄。search_codex は basis を返さない。
          ...(hasBasis ? { basis: [] } : {}),
          exposure: [
            {
              entryId: "entry",
              entryVersion: 1,
              appliedPhases: [],
              released: false,
            },
          ],
        },
      ],
    });
    const entry = {
      id: "entry",
      version,
      context_mode: contextMode,
      summary_present: "",
    };
    f.backend.dbExecute.mockImplementation(async (sql) => {
      const rows = sql.includes("FROM agent_runs")
        ? [{ tool_call_ledger: JSON.stringify(f.state.ledger) }]
        : sql.includes("FROM codex_entries")
          ? [entry]
          : sql.includes("FROM tree_nodes")
            ? [
                {
                  id: "scene",
                  parent_id: null,
                  node_type: "scene",
                  sort_order: "a",
                  story_time_order: null,
                },
              ]
            : sql.includes("FROM projects")
              ? [{ phase_resolution_mode: "reading" }]
              : [];
      return JSON.stringify({ rows });
    });
    f.backend.agentRunReadInteractions.mockResolvedValueOnce(
      JSON.stringify([
        {
          interactionId: "approval",
          toolCallId: approval.toolCallId,
          kind: "approval",
          status: "pending",
          resolution: null,
          version: 1,
        },
      ]),
    );

    const candidate = await readBatchResumeBeforeClaim(f.view, f.candidate);
    if (outcome === "block") {
      expect(candidate).toEqual({
        kind: "stop",
        reason: "blocked_hidden",
        markHidden: true,
      });
      expect(f.backend.agentRunReadInteractions).not.toHaveBeenCalled();
      return;
    }
    if (candidate.kind !== "candidate") throw new Error(candidate.reason);
    expect(candidate.reissueCardToolCallId).toBe(approval.toolCallId);
    const { sendTargets } = candidate;
    if (!sendTargets) throw new Error("読みの送信前照合が必要です");
    expect(sendTargets.items.map(({ source }) => source)).toEqual(
      outcome === "strip" && hasBasis ? ["injection", "tool"] : ["tool"],
    );
    const recheck = () =>
      recheckResumeSend(
        f.backend,
        f.identity,
        f.check,
        request.projectId,
        request.runId,
        sendTargets,
      );
    await expect(recheck()).resolves.toBe("continue");
    if (outcome === "keep") {
      entry.version++;
      await expect(recheck()).resolves.toBe("strip");
    }
    // 注入の有無にかかわらず検索結果の項目を照合する。
    entry.context_mode = "hidden";
    await expect(recheck()).resolves.toBe("blocked_hidden");
    expect(candidate.strippedToolCallIds).toEqual(
      outcome === "strip" ? [search.toolCallId] : [],
    );
    expect(candidate.batch.turns[0]!.results).toStrictEqual([
      outcome === "keep"
        ? saved
        : {
            toolUseId: search.toolCallId,
            content: `Error: ${request.fixedTexts.staleResult}`,
            summary: request.fixedTexts.staleResult,
            tokensUsed: 0,
            isError: true,
          },
    ]);
  },
);

function recheckEntry(f: ReturnType<typeof fixture>) {
  return recheckResumeSend(
    f.backend,
    f.identity,
    f.check,
    request.projectId,
    request.runId,
    {
      anchorSceneId: null,
      complete: true,
      items: [],
      updateTargetIds: ["entry"],
      reads: [],
      entriesWithLaterOutput: new Set(),
      injectedEntryIds: new Set(),
      injectedDefinitionIds: new Set(),
      stripped: new Set(),
    },
  );
}

it("送信前の印：初回の読みの後だけにあったゴミ箱の行も同名の項目と分けて覚える", async () => {
  const f = fixture();
  let trashReads = 0;
  f.backend.dbExecute.mockImplementation(async (sql) => {
    if (sql.includes("FROM codex_entries"))
      return JSON.stringify({
        rows: [
          {
            id: "entry",
            version: 1,
            context_mode: "always",
            summary_present: null,
          },
        ],
      });
    if (sql.includes("FROM projects"))
      return JSON.stringify({ rows: [{ phase_resolution_mode: "reading" }] });
    if (sql.includes("FROM trash_items") && ++trashReads === 2)
      return JSON.stringify({
        rows: [null, "always"].map((mode) => ({
          id: "entry",
          original_id: "entry",
          context_mode: "always",
          phases_unreadable: 0,
          context_mode_override: mode,
        })),
      });
    return '{"rows":[]}';
  });
  await expect(recheckEntry(f)).resolves.toBe("unverifiable");
  expect(trashReads).toBe(4);
});

it.each(["change_events", "trash_items", "codex_entries"])(
  "送信前の印：%s の不正な行を受け付けない",
  async (table) => {
    const f = fixture();
    f.backend.dbExecute.mockImplementation(async (sql) =>
      JSON.stringify({ rows: sql.includes(`FROM ${table}`) ? [{}] : [] }),
    );
    await expect(recheckEntry(f)).rejects.toMatchObject({
      status: "unavailable",
    });
    expect(f.backend.dbExecute).toHaveBeenLastCalledWith(
      expect.stringContaining(`FROM ${table}`),
      expect.any(Array),
      "all",
      JSON.stringify(f.identity),
    );
  },
);

it("claim の strip と新しい場面の strip が同時にある場合は送信しない", async () => {
  const f = fixture();
  const { checkpoint } = f.state;
  checkpoint.counters.totalCalls = 2;
  checkpoint.phase = "awaiting_response";
  f.view.ledgerEntryCount = 2;
  const ids = ["old", "current"];
  f.state.ledger = ids.map((id) => ({ ...f.ledgerEntry, toolCallId: id }));
  checkpoint.conversation[0].toolUseIds = ids;
  checkpoint.conversation[0].results = ids.map((toolUseId) => ({
    toolUseId,
    content: "場面",
    summary: "概要",
    isError: false,
    tokensUsed: 1,
    basis: [{ sourceKind: "tree_node", sourceId: toolUseId, version: "1" }],
  }));
  const rows = [{ id: "current", version: 1 }];
  f.backend.dbExecute.mockImplementation(async (sql) =>
    JSON.stringify({
      rows: sql.includes("FROM agent_runs")
        ? [{ tool_call_ledger: JSON.stringify(f.state.ledger) }]
        : sql.includes("SELECT id, version FROM tree_nodes")
          ? rows
          : [],
    }),
  );
  const candidate = await f.candidate();
  if (candidate.kind !== "candidate" || !candidate.sendTargets)
    throw new Error("場面の送信前照合が必要です");
  const { sendTargets } = candidate;
  expect(candidate.strippedToolCallIds).toEqual(["old"]);
  const recheck = () =>
    recheckResumeSend(
      f.backend,
      f.identity,
      f.check,
      request.projectId,
      request.runId,
      sendTargets,
    );
  await expect(recheck()).resolves.toBe("continue");
  rows.length = 0;
  await expect(recheck()).resolves.toBe("strip");
});

it.each<Partial<View>>([
  { resumable: false },
  { route: "mastra" },
  { checkpointStep: 0 },
  { finalizingTargetStatus: "cancelled" },
  { ledgerEntryCount: 0 },
  { waitingFor: "user_question" },
])("view の前提 %o が外れれば保存を読まない", async (view) => {
  const f = fixture();
  Object.assign(f.view, view);
  await expect(f.candidate()).resolves.toEqual({
    kind: "stop",
    reason: "ineligible_view",
    markHidden: false,
  });
  f.expectReads(0);
});

it.each([true, false])(
  "DR-A3R-22 の決定 9：画面が保存し直すので起点の user 行を条件にしない（保存済み=%s）",
  async (userMessageComplete) => {
    const f = fixture();
    f.persistence.userMessageComplete = userMessageComplete;
    await expect(
      readBatchResumeBeforeClaim(f.view, f.candidate),
    ).resolves.toMatchObject({ kind: "candidate" });
  },
);

it("完全保存なら起点を読まない", async () => {
  const f = fixture();
  f.persistence.assistantMessageComplete = true;
  await expect(f.candidate()).resolves.toEqual({
    kind: "stop",
    reason: "assistant_persisted",
    markHidden: false,
  });
  f.expectReads(1);
});

it("本文があっても部分保存なら台帳から候補を組み立てる", async () => {
  const f = fixture();
  f.persistence.assistantContentPresent = true;
  f.persistence.assistantPartial = true;
  await expect(f.candidate()).resolves.toMatchObject({ kind: "candidate" });
});

it.each([
  ["phase", "terminal"],
  ["phase", "question"],
  ["question", {}],
])("checkpoint の %s = %o を受理せず現在値を読まない", async (key, value) => {
  const f = fixture();
  Object.assign(f.state.checkpoint, { [key]: value });
  await expect(f.candidate()).resolves.toEqual({
    kind: "stop",
    reason: "unsupported_checkpoint",
    markHidden: false,
  });
  f.expectReads(2);
});

it.each<[string, (f: ReturnType<typeof fixture>) => void]>([
  [
    "起点不明",
    (f) => {
      f.state.checkpoint.origin.user.id = "other";
    },
  ],
  [
    "起点時刻不正",
    (f) => {
      f.state.checkpoint.origin.assistant.createdAt = "invalid";
    },
  ],
  [
    "limits 不正",
    (f) => {
      f.state.checkpoint.limits.tokenBudget = 0;
    },
  ],
  [
    "digest 不一致",
    (f) => {
      f.state.digest = "wrong-digest";
    },
  ],
  [
    "台帳不正",
    (f) => {
      f.state.ledger[0] = { ...f.ledgerEntry, executionState: "unknown" };
    },
  ],
])("%s の場合は unavailable にして現在値を読まない", async (_, setup) => {
  const f = fixture();
  setup(f);
  await expect(f.candidate()).rejects.toMatchObject({
    status: "unavailable",
    message: "unavailable",
  });
  f.expectReads(2);
});

function exposeEntry(f: ReturnType<typeof fixture>) {
  f.state.checkpoint.injection = {
    items: [
      { entryId: "entry", entryVersion: 1, appliedPhases: [], released: false },
    ],
    unrecorded: false,
  };
}

it("非公開に変わった露出は markHidden を返して承認を読まない", async () => {
  const f = fixture();
  exposeEntry(f);
  f.backend.dbExecute.mockResolvedValueOnce(
    JSON.stringify({
      rows: [
        {
          id: "entry",
          version: 2,
          context_mode: "hidden",
          summary_present: "",
        },
      ],
    }),
  );
  await expect(f.candidate()).resolves.toEqual({
    kind: "stop",
    reason: "blocked_hidden",
    markHidden: true,
  });
  expect(f.backend.dbExecute).toHaveBeenNthCalledWith(
    1,
    expect.stringContaining("FROM codex_entries"),
    [request.projectId, "entry"],
    "all",
    JSON.stringify(f.identity),
  );
  expect(f.backend.dbExecute).toHaveBeenNthCalledWith(
    2,
    expect.stringContaining("FROM codex_detail_definitions"),
    [request.projectId, "entry"],
    "all",
    JSON.stringify(f.identity),
  );
  f.expectReads(2, 5);
  expect(f.check).toHaveBeenCalledTimes(24);
});

it.each([
  ["現在値", new ReadFailure("conflict")],
  ["現在値", new Error("AGENT_RUN_QUIESCING")],
  ["承認", new ReadFailure("refused")],
  ["承認", new Error("AGENT_RUN_WORKSPACE_CHANGED")],
] as const)("%s の読みで起きた %s をそのまま投げる", async (source, error) => {
  const f = fixture();
  if (source === "現在値") {
    exposeEntry(f);
    f.backend.dbExecute.mockRejectedValueOnce(error);
  } else f.backend.agentRunReadInteractions.mockRejectedValueOnce(error);
  await expect(f.candidate()).rejects.toBe(error);
  f.expectReads(2, source === "現在値" ? 1 : 0, source === "承認" ? 1 : 0);
});

it("checkpoint 枠を超える batch に台帳の byte 枠を加える", async () => {
  const f = fixture();
  f.state.checkpoint.conversation[0].text = "t".repeat(160_000);
  f.state.ledger[0] = {
    ...f.ledgerEntry,
    canonicalArgs: { sceneId: "s".repeat(160_000) },
  };
  const candidate = await f.candidate();
  expect(candidate.kind).toBe("candidate");
  if (candidate.kind !== "candidate") throw new Error("expected candidate");
  expect(Buffer.byteLength(JSON.stringify(candidate.batch))).toBeGreaterThan(
    deriveCheckpointByteCap(f.state.checkpoint.limits.tokenBudget),
  );
});

it("batch が収まっても固定結果を加えた checkpoint が上限を超えれば止める", async () => {
  const f = fixture();
  const { checkpoint } = f.state;
  const response = checkpoint.conversation[0];
  const cap = deriveCheckpointByteCap(checkpoint.limits.tokenBudget);
  response.text += "x".repeat(
    cap - Buffer.byteLength(JSON.stringify(checkpoint)),
  );
  f.state.ledger[0] = { ...f.ledgerEntry, name: "update_foreshadow" };
  f.backend.agentRunReadInteractions.mockResolvedValueOnce(
    JSON.stringify([
      {
        interactionId: "approval",
        toolCallId: f.ledgerEntry.toolCallId,
        kind: "approval",
        status: "resolved",
        resolution: "rejected",
        version: 1,
      },
    ]),
  );
  await expect(f.candidate()).resolves.toEqual({
    kind: "stop",
    reason: "invalid_adopted_checkpoint",
    markHidden: false,
  });
  f.expectReads(2, 0, 1);
});

it.each<[string, (candidate: Candidate) => Partial<Candidate>, boolean]>([
  ["同じ値", () => ({}), true],
  [
    "オブジェクトの欄順",
    ({ batch }) => ({
      batch: {
        phase: batch.phase,
        savedLimits: batch.savedLimits,
        turns: batch.turns,
        counters: batch.counters,
      },
    }),
    true,
  ],
  ["strip の順と重複", () => ({ strippedToolCallIds: ["b", "a", "b"] }), true],
  ["step", ({ step }) => ({ step: step + 1 }), false],
  ["digest", () => ({ digest: "different" }), false],
  ["batch", ({ batch }) => ({ batch: { ...batch, turns: [] } }), false],
  [
    "カードの再発行",
    ({ hasReissueCard }) => ({ hasReissueCard: !hasReissueCard }),
    false,
  ],
  [
    "出し直すカードの呼び出し ID",
    () => ({ reissueCardToolCallId: "call" }),
    false,
  ],
  [
    "adopted",
    ({ adopted }) => ({ adopted: { ...adopted, injection: undefined } }),
    false,
  ],
  [
    "adopted の欄順",
    ({ adopted: { v, ...rest } }) => ({ adopted: { ...rest, v } }),
    true,
  ],
  [
    "ledger",
    ({ ledger }) => ({ ledger: [{ ...ledger[0], model: "other" }] }),
    false,
  ],
  ["承認の状態", () => ({ interactionStates: ["pending"] }), false],
  ["待っている承認", () => ({ pending: ["interaction", 2] }), false],
  ["strip の件数", () => ({ strippedToolCallIds: ["a"] }), false],
  ["strip の要素", () => ({ strippedToolCallIds: ["a", "c"] }), false],
])("候補の比較 %s は期待どおり", async (_, change, expected) => {
  const f = fixture();
  const candidate = await f.candidate();
  if (candidate.kind !== "candidate") throw new Error("expected candidate");
  const a = { ...candidate, strippedToolCallIds: ["a", "b"] };
  expect(isSameBatchCandidate(a, { ...structuredClone(a), ...change(a) })).toBe(
    expected,
  );
});

it("組み立てた batch の形が不正なら返さない", async () => {
  const f = fixture();
  // 実行 ID の長さの上限は台帳の解析も fold も見ないので、main の形の検査が止める。
  const executionId = "e".repeat(10_000);
  Object.assign(f.state.checkpoint.conversation[0], { executionId });
  f.state.ledger[0] = { ...f.ledgerEntry, executionId };
  await expect(f.candidate()).rejects.toMatchObject({ status: "unavailable" });
});

it("view と要求の run が違えば何も読まない", async () => {
  const f = fixture();
  f.view.runId = "other-run";
  await expect(f.candidate()).rejects.toMatchObject({ status: "unavailable" });
  expect(f.backend.dbExecute).not.toHaveBeenCalled();
  expect(f.backend.agentRunReadInteractions).not.toHaveBeenCalled();
});

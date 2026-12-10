import { expect, it, vi } from "vitest";
import { deriveCheckpointByteCap } from "../shared/agentRunLimits.js";
import { isAgentRunResumeResponse } from "../shared/agentRunResumeWire.js";
import { buildAgentRunAdoptBatch } from "./agentRunAdoptBatch.js";
import { judgeBatchResumeRecords } from "./agentRunBatchResumeRecords.js";
import {
  buildAgentRunCutCheckpoint,
  buildAgentRunResponseCheckpoint,
  buildInitialAgentRunCheckpoint,
} from "./agentRunCheckpoint.js";
import { ReadFailure, type Reader } from "./agentRunInterrupted.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import {
  markAdoptedCheckpointAwaiting,
  type buildAdoptedBatchCheckpoint,
} from "./agentRunResumeAdopted.js";
import {
  isSameBatchCandidate,
  readBatchResumeBeforeClaim,
  readBatchResumeCandidate,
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
  fixedTexts: {
    alreadyExecuted: "実行済み",
    executionFailed: "失敗",
    rejected: "却下",
    notExecuted: "未実行",
    staleResult: "古い結果",
  },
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
      Array.from({ length: nativeCount }, (_, index) =>
        index % 2 === 0
          ? "agentRunReadTurnPersistence"
          : "agentRunReadResumeState",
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

it("承認の却下を読み、要求の固定文で結果を組み立てる", async () => {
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

function fixedWriteFixture(
  name: string,
  approval: "rejected" | "superseded" | "expired" | "approved" | "none",
  executionState: AgentRunLedgerEntry["executionState"],
) {
  const f = fixture();
  const write = {
    ...f.ledgerEntry,
    name,
    executionState,
    capabilityState: executionState === "committed" ? "consumed" : "not_issued",
  } satisfies AgentRunLedgerEntry;
  f.state.ledger = [write];
  if (approval !== "none") {
    const resolved = approval === "approved" || approval === "rejected";
    f.backend.agentRunReadInteractions.mockResolvedValue(
      JSON.stringify([
        {
          interactionId: "approval",
          toolCallId: write.toolCallId,
          kind: "approval",
          status: resolved ? "resolved" : approval,
          resolution: resolved ? approval : null,
          version: 1,
        },
      ]),
    );
  }
  return { ...f, write };
}

function fixedError(toolUseId: string, summary: string) {
  return {
    toolUseId,
    content: `Error: ${summary}`,
    isError: true,
    summary,
    tokensUsed: 0,
  };
}

it.each([
  ["create_codex_entry", "rejected"],
  ["create_codex_entry", "superseded"],
  ["update_codex_entry", "rejected"],
  ["update_codex_entry", "superseded"],
] as const)(
  "%s の %s の固定エラーを保存し、履歴から再々開する",
  async (name, approval) => {
    const f = fixedWriteFixture(name, approval, "failed");
    const result = fixedError(
      f.write.toolCallId,
      approval === "rejected"
        ? request.fixedTexts.rejected
        : request.fixedTexts.notExecuted,
    );
    const candidate = await readBatchResumeBeforeClaim(f.view, f.candidate);
    if (candidate.kind !== "candidate") throw new Error(candidate.reason);
    expect(candidate.batch.turns[0].results).toStrictEqual([result]);
    expect(candidate.hasReissueCard).toBe(false);
    expect(candidate.reissueCardToolCallId).toBeNull();
    expect
      .soft(candidate.adopted.conversation[0].results)
      .toStrictEqual([{ ...result, exposure: [] }]);
    f.expectReads(2, 0, 1);

    // 採用後の注入到着と計数の cut を通し、次の応答で中断した状態にする。
    const injected = buildAgentRunCutCheckpoint(
      markAdoptedCheckpointAwaiting(candidate.adopted, 2),
      undefined,
      { kind: "injection", generation: 2, items: [], unrecorded: false },
    );
    if (!injected || typeof injected === "string")
      throw new Error("注入の記録に失敗");
    const counted = buildAgentRunCutCheckpoint(
      injected.checkpoint,
      buildAgentRunAdoptBatch(injected.checkpoint, [f.write]),
      {
        kind: "counters",
        counters: { ...injected.checkpoint.counters, totalCalls: 1 },
      },
    );
    if (!counted || typeof counted === "string")
      throw new Error("計数の記録に失敗");
    const next = {
      ...f.ledgerEntry,
      executionId: "later",
      toolCallId: "later-call",
    };
    const interrupted = buildAgentRunResponseCheckpoint(counted.checkpoint, {
      executionId: next.executionId,
      toolUses: [{ id: next.toolCallId }],
    })!;
    const ledger = [f.write, next];
    expect
      .soft(judgeBatchResumeRecords(interrupted.checkpoint, ledger))
      .toStrictEqual({ ok: true });
    f.state.checkpoint = interrupted.checkpoint;
    f.state.ledger = ledger;
    f.view.ledgerEntryCount = ledger.length;
    const resumed = await readBatchResumeBeforeClaim(f.view, f.candidate);
    if (resumed.kind !== "candidate") throw new Error(resumed.reason);
    expect(resumed.batch.turns.map(({ results }) => results)).toStrictEqual([
      [result],
      [],
    ]);
    expect(resumed.adopted.conversation[0].results).toStrictEqual([
      { ...result, exposure: [] },
    ]);
    expect(resumed.hasReissueCard).toBe(false);
    f.expectReads(4, 0, 2);
  },
);

it.each([
  ["update_foreshadow", "rejected", "failed", request.fixedTexts.rejected],
  ["update_codex_entry", "none", "pending", request.fixedTexts.notExecuted],
  ["update_codex_entry", "expired", "pending", request.fixedTexts.notExecuted],
  [
    "update_codex_entry",
    "approved",
    "failed",
    request.fixedTexts.executionFailed,
  ],
  [
    "update_codex_entry",
    "approved",
    "committed",
    request.fixedTexts.alreadyExecuted,
  ],
] as const)(
  "%s の %s / %s の対象外の固定結果に露出を足さない",
  async (name, approval, execution, summary) => {
    const f = fixedWriteFixture(name, approval, execution);
    const result =
      execution === "committed"
        ? {
            ...fixedError(f.write.toolCallId, summary),
            content: summary,
            isError: false,
          }
        : fixedError(f.write.toolCallId, summary);
    const candidate = await f.candidate();
    if (candidate.kind !== "candidate") throw new Error(candidate.reason);
    expect(candidate.batch.turns[0].results).toStrictEqual([result]);
    expect(candidate.adopted.conversation[0].results).toStrictEqual([result]);
  },
);

it("固定文と同じ通常 error cut は露出を記録せず、旧結果として拒む", async () => {
  const f = fixedWriteFixture("update_codex_entry", "rejected", "failed");
  const checkpoint = { ...f.state.checkpoint, phase: "batch" as const };
  checkpoint.counters.totalCalls = 1;
  const result = fixedError(f.write.toolCallId, request.fixedTexts.rejected);
  const cut = buildAgentRunCutCheckpoint(
    checkpoint,
    buildAgentRunAdoptBatch(checkpoint, [f.write]),
    { kind: "tool_result", ...result, exposure: [] },
  );
  if (!cut || typeof cut === "string") throw new Error("結果の記録に失敗");
  expect(cut.checkpoint.conversation[0].results).toStrictEqual([result]);
  f.state.checkpoint = cut.checkpoint;
  await expect(f.candidate()).resolves.toStrictEqual({
    kind: "stop",
    reason: "records_incomplete",
    markHidden: false,
  });
  f.expectReads(2);
});

it.each(["rejected", "none"] as const)(
  "既存の Codex 結果 (%s) は、同じ固定文でも保存済みの露出と basis を保つ",
  async (approval) => {
    const rejected = approval === "rejected";
    const f = fixedWriteFixture(
      "create_codex_entry",
      approval,
      rejected ? "failed" : "committed",
    );
    const wire = rejected
      ? fixedError(f.write.toolCallId, request.fixedTexts.rejected)
      : {
          toolUseId: f.write.toolCallId,
          isError: false,
          content: '{"id":"entry"}',
          summary: "作成済み",
          tokensUsed: 4,
        };
    const saved = {
      ...wire,
      exposure: [
        {
          entryId: "entry",
          entryVersion: 1,
          appliedPhases: [],
          released: false,
        },
      ],
      basis: [
        { sourceKind: "codex_entry" as const, sourceId: "entry", version: "1" },
      ],
    };
    f.state.checkpoint.conversation[0].results = [saved];
    f.state.checkpoint.counters.totalCalls = 1;
    f.state.checkpoint.counters.totalTokens = wire.tokensUsed;
    f.state.checkpoint.turn.effectiveSceneId = "scene";
    f.backend.dbExecute.mockImplementation(async (sql) =>
      JSON.stringify({
        rows: sql.includes("FROM codex_entries")
          ? [
              {
                id: "entry",
                version: 1,
                context_mode: "always",
                summary_present: null,
              },
            ]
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
              : [],
      }),
    );
    const candidate = await f.candidate();
    if (candidate.kind !== "candidate") throw new Error(candidate.reason);
    expect(candidate.batch.turns[0].results).toStrictEqual([wire]);
    expect(candidate.adopted.conversation[0].results).toStrictEqual([saved]);
  },
);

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
    f.backend.dbExecute.mockImplementation(async (sql) => {
      const rows = sql.includes("FROM codex_entries")
        ? [
            {
              id: "entry",
              version,
              context_mode: contextMode,
              summary_present: "",
            },
          ]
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
  f.expectReads(2, 4);
  expect(f.check).toHaveBeenCalledTimes(20);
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

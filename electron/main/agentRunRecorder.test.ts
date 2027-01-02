import { createHash } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AGENT_APPROVAL_PROTECTED_TOOL_NAMES } from "../shared/agentApprovalChannel.js";
import type {
  AgentRunCheckpointCounters,
  AgentRunCheckpointCut,
} from "../shared/agentRunCheckpointWire.js";
import { parseAgentRunCheckpointRequest } from "../shared/agentRunCheckpointWire.js";
import {
  AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES,
  AGENT_RUN_RESUME_ACK_DEADLINE_MS,
  AGENT_RUN_RESUME_ACK_REPLY_MS,
  deriveCheckpointByteCap,
} from "../shared/agentRunLimits.js";
import loopCheckpoint from "../shared/__fixtures__/agentLoopCheckpoint.json" with { type: "json" };
import { deferred } from "../test-fixtures/deferred.js";
import * as checkpointModule from "./agentRunCheckpoint.js";
import type { AgentRunCheckpointV1 } from "./agentRunCheckpoint.js";
import { createAgentRunRecorder } from "./agentRunRecorder.js";
import type {
  AgentRunLedgerEntry,
  AgentRunState,
  OpenResumeApproval,
  ResumeApproval,
} from "./agentRunRecorderPort.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";

vi.mock("electron", () => ({ dialog: {} }));

const turn = {
  senderId: 7,
  operationId: "turn",
  projectId: "project",
  chatSessionId: "chat",
  route: "legacy",
  userMessageId: "user",
  assistantMessageId: "assistant",
  providerId: "provider",
  modelId: "model",
  endpointHash: "endpoint-hash",
} as const;

const checkpointTurn = {
  ...turn,
  userMessage: "作者本文の固有マーカー d9f774",
  w0: {
    userCreatedAt: "2026-12-03T03:00:00.000Z",
    assistantCreatedAt: "2026-12-03T03:00:00.001Z",
    turn: {
      activeSceneId: "scene",
      effectiveSceneId: "effective",
      mentionedSceneIds: ["scene-2", "scene-3"],
      mentionedCodexIds: ["codex", "codex-2"],
      commandInstruction: "指示の固有マーカー a2b006",
    },
    limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
  },
};

const response = {
  ...turn,
  executionId: "execution",
  chatMessageId: turn.assistantMessageId,
  model: "model",
  toolUses: [
    { id: "write-1", name: "write", input: { title: "private body" } },
    { id: "read-1", name: "read", input: { z: [2, false], a: "first" } },
  ],
};

const resolveInput = {
  senderId: turn.senderId,
  projectId: turn.projectId,
  executionId: response.executionId,
};

const approval = {
  runId: "run-1",
  interactionId: "approval-1",
  executionId: response.executionId,
  toolCallId: "write-1",
  toolName: "write",
  argsDigest: "gate-digest",
  request: "private request",
  targetBasis: null,
};

type RunRow = AgentRunState & {
  projectId: string;
  chatSessionId: string;
  ownedByCaller: boolean;
  target?: string;
};

type Payload = {
  runId: string;
  version?: number;
  expectedVersion?: number;
  runVersion?: number;
  target?: string;
  userMessageComplete?: boolean;
  assistantMessageComplete?: boolean;
};

function defer() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function fixture(
  readTurnPersistence?: Parameters<
    typeof createAgentRunRecorder
  >[0]["readTurnPersistence"],
  approvalRuns?: Parameters<typeof createAgentRunRecorder>[0]["approvalRuns"],
) {
  let enabled = true;
  const rows = new Map<string, RunRow>();
  const toolCalls = new Map<string, Set<string>>();
  function row(id: string) {
    const state = rows.get(id);
    if (!state) throw new Error("AGENT_RUN_NOT_FOUND");
    return state;
  }
  function add({ runId, projectId, chatSessionId }: RunRow) {
    if (
      [...rows.values()].some(
        (run) =>
          run.chatSessionId === chatSessionId &&
          [
            "running",
            "waiting_user",
            "waiting_approval",
            "finalizing",
            "interrupted",
          ].includes(run.status),
      )
    ) {
      throw new Error("AGENT_RUN_UNFINISHED_SESSION_EXISTS");
    }
    const state: RunRow = {
      runId,
      projectId,
      chatSessionId,
      ownedByCaller: true,
      version: 0,
      status: "running",
    };
    rows.set(runId, state);
    return state;
  }
  function change(payload: Payload, status: AgentRunState["status"]) {
    const state = row(payload.runId);
    const version =
      payload.version ?? payload.expectedVersion ?? payload.runVersion;
    if (state.version !== version) {
      throw new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
    }
    const next = { ...state, version: state.version + 1, status };
    rows.set(next.runId, next);
    return next;
  }
  function wire<T>(op: (payload: T) => unknown) {
    return vi.fn(async (payload: unknown) => JSON.stringify(op(payload as T)));
  }
  const writeVoid = () =>
    wire(({ runId }: Payload) => {
      row(runId);
      return null;
    });
  const backend = {
    agentRunStart: wire(add),
    agentRunWriteCheckpoint: wire(() => null),
    agentRunStartSuperseding: wire(
      ({
        oldRunId,
        oldVersion,
        newRun,
      }: {
        oldRunId: string;
        oldVersion: number;
        newRun: RunRow;
      }) => ({
        discarded: change(
          { runId: oldRunId, version: oldVersion },
          "discarded",
        ),
        started: add(newRun),
      }),
    ),
    agentRunGetStatus: wire(({ runId }: Payload) => rows.get(runId) ?? null),
    agentRunListFinalizing: wire(() => []),
    agentRunListOwned: wire(() => []),
    agentRunRecover: wire(() => []),
    agentRunAppendToolCalls: wire(
      ({ runId, entries }: Payload & { entries: AgentRunLedgerEntry[] }) => {
        const { status } = row(runId);
        if (!["running", "waiting_user", "waiting_approval"].includes(status)) {
          throw new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
        }
        const calls = new Set(toolCalls.get(runId));
        for (const { executionId, toolCallId } of entries) {
          const key = JSON.stringify([executionId, toolCallId]);
          if (calls.has(key))
            throw new Error("AGENT_RUN_DUPLICATE_TOOL_CALL_ID");
          calls.add(key);
        }
        toolCalls.set(runId, calls);
        return null;
      },
    ),
    agentRunAddAuditExecutionId: writeVoid(),
    agentRunMarkNotResumable: wire(({ runId }: Payload) => row(runId)),
    agentRunBeginFinalizing: wire((payload: Payload) => {
      const next = { ...change(payload, "finalizing"), target: payload.target };
      rows.set(next.runId, next);
      return next;
    }),
    agentRunFinishFinalizing: wire((payload: Payload) =>
      change(payload, "completed"),
    ),
    agentRunFinishWithoutMessages: wire((payload: Payload) =>
      change(payload, "cancelled"),
    ),
    agentRunInterrupt: wire((payload: Payload) => {
      const { runId, version, status } = change(payload, "interrupted");
      return { runId, version, status };
    }),
    agentRunRecoverFinalizing: wire((payload: Payload) => {
      const { runId, version, target } = row(payload.runId);
      if (payload.userMessageComplete && payload.assistantMessageComplete) {
        const next = change(
          payload,
          target === "user_stop" ? "cancelled" : "completed",
        );
        return {
          runId,
          version: next.version,
          status: next.status,
          outcome: "finalized",
        };
      }
      if (target === "user_stop")
        return { runId, version, outcome: "needs_stop_message_replay" };
      const next = change(payload, "interrupted");
      return { runId, version: next.version, outcome: "interrupted" };
    }),
    agentRunOpenApproval: wire((payload: Payload) => ({
      ...change(payload, "waiting_approval"),
      interactionVersion: 0,
    })),
    agentRunDecideApproval: wire((payload: Payload) =>
      change(payload, "running"),
    ),
    agentRunInvalidateApproval: wire((payload: Payload) =>
      change(payload, "running"),
    ),
    agentRunGetPendingApproval: wire(({ runId }: Payload) =>
      row(runId).status === "waiting_approval"
        ? {
            interactionId: approval.interactionId,
            interactionVersion: 2,
            executionId: approval.executionId,
            toolCallId: approval.toolCallId,
            toolName: approval.toolName,
            argsDigest: approval.argsDigest,
            targetBasis: approval.targetBasis,
          }
        : null,
    ),
    agentRunUpdateToolCall: writeVoid(),
  };
  const toolInputDigest = vi.fn((name: string) =>
    name === "write" ? "gate-digest" : null,
  );
  let count = 0;
  const warn = vi.fn();
  const isEnabled = vi.fn(() => enabled);
  const recorder = createAgentRunRecorder({
    backend,
    isEnabled,
    toolInputDigest,
    newRunId: () => `run-${++count}`,
    readTurnPersistence,
    approvalRuns,
    logger: { warn },
  });
  async function recordedRun(
    input: ReturnType<typeof switchResponse> = response,
  ) {
    expect((await recorder.start(input)).kind).toBe("recorded");
    expect(await recorder.recordResponse(input)).toBe("recorded");
    const result = recorder.resolveRun(input);
    if (result.kind !== "recorded") throw new Error("expected recorded Run");
    return result;
  }
  return {
    backend,
    isEnabled,
    recorder,
    recordedRun,
    rows,
    toolInputDigest,
    warn,
    disable: () => {
      enabled = false;
    },
  };
}

function switchResponse(id: string) {
  return { ...response, operationId: id, chatSessionId: id, executionId: id };
}

describe("再開 ACK の executionId 登録", () => {
  const pendingApproval = {
    interaction: {
      interactionId: approval.interactionId,
      executionId: approval.executionId,
      version: 2,
      toolCallId: approval.toolCallId,
      toolName: approval.toolName,
      argsDigest: approval.argsDigest,
      targetBasis: approval.targetBasis,
    },
    ledgerEntry: {
      executionId: approval.executionId,
      toolCallId: approval.toolCallId,
      name: approval.toolName,
      canonicalArgs: {},
      argsDigest: approval.argsDigest,
      chatMessageId: response.chatMessageId,
      mainOwnedProvenanceId: "",
      model: response.model,
      capabilityState: "awaiting_approval",
      executionState: "pending",
    },
  } satisfies ResumeApproval;

  function resumeFixture() {
    const approvalRuns = {
      close: vi.fn(),
      closeSender: vi.fn(),
      closeAll: vi.fn(),
    };
    const f = fixture(undefined, approvalRuns);
    onTestFinished(() => f.recorder.forgetAll());
    const initial =
      checkpointModule.buildInitialAgentRunCheckpoint(checkpointTurn);
    if (!initial) throw new Error("expected checkpoint");
    const { checkpoint } = initial;
    function adopt(
      runId: string,
      operationId: string,
      claimAt = performance.now(),
      options: { status?: "waiting_approval"; approval?: ResumeApproval } = {},
    ) {
      const expectedVersion = f.rows.get(runId)?.version ?? 1;
      const key = { ...turn, operationId, chatSessionId: runId };
      f.rows.set(runId, {
        ...key,
        runId,
        ownedByCaller: true,
        version: expectedVersion + 1,
        status: options.status ?? "running",
      });
      f.recorder.openInterruptedRun().adoptResume(
        {
          ...key,
          runId,
          expectedVersion,
          requestId: operationId,
          ...options,
        },
        "fingerprint",
        { value: checkpoint, step: 2 },
        claimAt,
        turn,
        undefined,
        response.executionId,
      );
      return { senderId: key.senderId, operationId, projectId: key.projectId };
    }
    return {
      backend: f.backend,
      recorder: f.recorder,
      rows: f.rows,
      approvalRuns,
      adopt,
      resolve: () => f.recorder.resolveRun(resolveInput),
    };
  }

  it("waiting_approval の ACK は印を保存し、timer を解除する", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const f = resumeFixture();
    const runId = "waiting-run";
    const key = f.adopt(runId, "resume", undefined, {
      status: "waiting_approval",
    });
    const openApproval = vi.fn<OpenResumeApproval>().mockResolvedValue({
      kind: "opened",
    });

    await expect(
      f.recorder.acknowledgeResume(key, true, openApproval),
    ).resolves.toBe(true);
    expect(f.backend.agentRunWriteCheckpoint).toHaveBeenCalledOnce();
    expect(openApproval).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(AGENT_RUN_RESUME_ACK_DEADLINE_MS);
    expect(f.backend.agentRunInterrupt).not.toHaveBeenCalled();
    expect(f.rows.get(runId)?.status).toBe("waiting_approval");
  });

  it("waiting_approval の ACK が届かなければ実状態を使って中断する", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const f = resumeFixture();
    const runId = "waiting-run";
    f.adopt(runId, "resume", undefined, { status: "waiting_approval" });

    await vi.advanceTimersByTimeAsync(AGENT_RUN_RESUME_ACK_DEADLINE_MS);
    expect(f.backend.agentRunInterrupt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ runId, expectedStatus: "waiting_approval" }),
    );
    expect(f.rows.get(runId)?.status).toBe("interrupted");
  });

  it("二重 ACK は列の外の段 8 と、その後の印の保存を共有する", async () => {
    const f = resumeFixture();
    const runId = "waiting-run";
    const key = f.adopt(runId, "resume", undefined, {
      status: "waiting_approval",
      approval: pendingApproval,
    });
    const entered = deferred<void>();
    const release = deferred<void>();
    onTestFinished(() => release.resolve());
    const order: string[] = [];
    const openApproval = vi.fn<OpenResumeApproval>(async () => {
      const handle = f.resolve();
      if (handle.kind !== "recorded") throw new Error("expected recorded Run");
      await handle.transact(async (version) => ({
        runId,
        version,
        status: "waiting_approval",
      }));
      order.push("open");
      entered.resolve();
      await release.promise;
      return { kind: "opened" };
    });
    f.backend.agentRunWriteCheckpoint.mockImplementationOnce(async () => {
      order.push("checkpoint");
      return "null";
    });

    const first = f.recorder.acknowledgeResume(key, true, openApproval);
    await Promise.race([entered.promise, first]);
    expect(order).toEqual(["open"]);
    const replay = f.recorder.acknowledgeResume(key, true, openApproval);
    release.resolve();

    await expect(Promise.all([first, replay])).resolves.toEqual([true, true]);
    await expect(
      f.recorder.acknowledgeResume(key, true, openApproval),
    ).resolves.toBe(true);
    expect(openApproval).toHaveBeenCalledExactlyOnceWith({
      runId,
      ...pendingApproval,
    });
    expect(order).toEqual(["open", "checkpoint"]);
    expect(f.approvalRuns.close).not.toHaveBeenCalled();
  });

  it.each(["unavailable", "superseded", "例外", "配線なし"] as const)(
    "段 8 が %s なら印を書かず、Interaction を残して中断する",
    async (scenario) => {
      const f = resumeFixture();
      const runId = "waiting-run";
      const key = f.adopt(runId, "resume", undefined, {
        status: "waiting_approval",
        approval: pendingApproval,
      });
      const openApproval =
        scenario === "配線なし"
          ? undefined
          : vi.fn<OpenResumeApproval>(async () => {
              if (scenario === "例外") throw new Error("open failed");
              return { kind: scenario };
            });

      await expect(
        f.recorder.acknowledgeResume(key, true, openApproval),
      ).resolves.toBe(false);
      expect(f.backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
      expect(f.backend.agentRunInvalidateApproval).not.toHaveBeenCalled();
      expect(f.approvalRuns.close).not.toHaveBeenCalled();
      expect(f.rows.get(runId)?.status).toBe("interrupted");
      expect(f.resolve()).toEqual({ kind: "unrecorded" });
      const next = f.adopt("another-run", "next");
      await expect(f.recorder.acknowledgeResume(next, true)).resolves.toBe(
        true,
      );
      expect(f.resolve()).toMatchObject({
        kind: "recorded",
        runId: "another-run",
      });
    },
  );

  it.each(["印の保存に失敗", "返事の期限切れ", "通知の列で待って期限切れ"])(
    "段 8 が opened を返した後に %s なら待ちを閉じて中断する",
    async (scenario) => {
      const f = resumeFixture();
      const runId = "waiting-run";
      const key = f.adopt(runId, "resume", undefined, {
        status: "waiting_approval",
        approval: pendingApproval,
      });
      const beganAt = performance.now();
      const now = vi.spyOn(performance, "now").mockReturnValue(beganAt);
      onTestFinished(() => {
        now.mockRestore();
      });
      const expired = scenario !== "印の保存に失敗";
      const routeDeadlineAt =
        scenario === "通知の列で待って期限切れ" ? beganAt + 100 : undefined;
      const openApproval = vi.fn<OpenResumeApproval>(async () => {
        const replyBy =
          routeDeadlineAt ?? beganAt + AGENT_RUN_RESUME_ACK_REPLY_MS;
        if (expired) now.mockReturnValue(replyBy + 1);
        return { kind: "opened" };
      });
      f.backend.agentRunWriteCheckpoint.mockRejectedValueOnce(
        new Error("checkpoint failed"),
      );

      await expect(
        f.recorder.acknowledgeResume(
          { ...key, routeDeadlineAt },
          true,
          openApproval,
        ),
      ).resolves.toBe(false);
      expect(f.backend.agentRunWriteCheckpoint).toHaveBeenCalledTimes(
        expired ? 0 : 1,
      );
      expect(f.approvalRuns.close).toHaveBeenCalledExactlyOnceWith(
        key,
        "interrupted",
      );
      expect(f.approvalRuns.close.mock.invocationCallOrder[0]).toBeLessThan(
        f.backend.agentRunInterrupt.mock.invocationCallOrder[0],
      );
      expect(f.backend.agentRunInvalidateApproval).not.toHaveBeenCalled();
      expect(f.rows.get(runId)?.status).toBe("interrupted");
      expect(f.resolve()).toEqual({ kind: "unrecorded" });
    },
  );

  it("初回 ACK で登録し、再 ACK では同じ登録を使う", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const f = resumeFixture();
    const key = f.adopt("resumed-run", "resume");
    const openApproval = vi.fn<OpenResumeApproval>();
    expect(f.resolve()).toEqual({ kind: "unrecorded" });
    expect(await f.recorder.acknowledgeResume(key, true, openApproval)).toBe(
      true,
    );
    expect(openApproval).not.toHaveBeenCalled();
    const handle = f.resolve();
    expect(handle).toMatchObject({ kind: "recorded", runId: "resumed-run" });
    if (handle.kind !== "recorded") throw new Error("expected recorded Run");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await f.recorder.acknowledgeResume(key, true)).toBe(true);
    expect(handle.isCurrent()).toBe(true);
    expect(f.resolve()).toMatchObject({
      kind: "recorded",
      runId: "resumed-run",
    });
  });

  it("同じ回が予約した executionId は ACK 成功時に recorded になる", async () => {
    const f = resumeFixture();
    const runId = "resumed-run";
    const key = f.adopt(runId, "resume");
    const entered = deferred<void>();
    const release = deferred<void>();
    onTestFinished(() => release.resolve());
    f.backend.agentRunAppendToolCalls.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return "null";
    });
    const append = f.recorder.appendToolCalls(runId, [
      {
        executionId: response.executionId,
        toolCallId: approval.toolCallId,
        name: approval.toolName,
        argsDigest: approval.argsDigest,
        canonicalArgs: {},
        chatMessageId: response.chatMessageId,
        mainOwnedProvenanceId: "",
        model: response.model,
        capabilityState: "not_issued",
        executionState: "pending",
      },
    ]);
    await entered.promise;
    const ack = f.recorder.acknowledgeResume(key, true);
    expect(f.resolve()).toEqual({ kind: "unrecorded" });
    expect(f.backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
    release.resolve();
    await append;
    await expect(ack).resolves.toBe(true);
    expect(f.resolve()).toMatchObject({ kind: "recorded", runId });
  });

  it.each(["provider 制限", "期限切れ"])(
    "%s の ACK では登録しない",
    async (reason) => {
      const f = resumeFixture();
      const expired = reason === "期限切れ";
      const key = f.adopt(
        "denied-run",
        "denied",
        expired ? performance.now() - 16_000 : undefined,
      );
      expect(await f.recorder.acknowledgeResume(key, expired)).toBe(false);
      expect(f.resolve()).toEqual({ kind: "unrecorded" });

      const allowed = f.adopt("allowed-run", "allowed");
      expect(await f.recorder.acknowledgeResume(allowed, true)).toBe(true);
      expect(f.resolve()).toMatchObject({
        kind: "recorded",
        runId: "allowed-run",
      });
    },
  );

  it("別の回と executionId が衝突したら、以後の ACK でも unrecorded のまま", async () => {
    const f = resumeFixture();
    const first = f.adopt("first-run", "first");
    expect(await f.recorder.acknowledgeResume(first, true)).toBe(true);
    expect(f.resolve()).toMatchObject({ kind: "recorded", runId: "first-run" });
    const second = f.adopt("second-run", "second");
    expect(await f.recorder.acknowledgeResume(second, true)).toBe(true);
    expect(f.resolve()).toEqual({ kind: "unrecorded" });
    const third = f.adopt("third-run", "third");
    expect(await f.recorder.acknowledgeResume(third, true)).toBe(true);
    expect(f.resolve()).toEqual({ kind: "unrecorded" });
  });

  it("中断で解決できなくなり、再 claim で古い登録を外す", async () => {
    const f = resumeFixture();
    const first = f.adopt("resumed-run", "first");
    expect(await f.recorder.acknowledgeResume(first, true)).toBe(true);
    const handle = f.resolve();
    if (handle.kind !== "recorded") throw new Error("expected recorded Run");
    expect(handle.isCurrent()).toBe(true);

    await expect(
      f.recorder.interruptSender(turn.senderId, "renderer_lost"),
    ).resolves.toEqual([]);
    expect(f.resolve()).toEqual({ kind: "unrecorded" });
    const next = f.adopt("resumed-run", "next");
    expect(handle.isCurrent()).toBe(false);
    expect(f.resolve()).toEqual({ kind: "unrecorded" });
    expect(await f.recorder.acknowledgeResume(next, true)).toBe(true);
    expect(f.resolve()).toMatchObject({
      kind: "recorded",
      runId: "resumed-run",
    });
    expect(handle.isCurrent()).toBe(false);
  });
});

describe("応答直後のチェックポイント", () => {
  const text = { type: "text", content: "本文の固有マーカー b933d4" };
  const thinking = {
    type: "thinking",
    content: "思考の固有マーカー 33fd9e",
    signature: "署名の固有マーカー 567f2b",
    summary: "要約",
  };
  const secondThinking = {
    ...thinking,
    content: "続く思考",
    signature: "別の署名",
  };
  const first = {
    ...response,
    responseBlocks: [text, thinking, secondThinking],
  };
  const last = { ...first, executionId: "last", toolUses: [] };

  it("台帳の後に応答を順に保存し、終端の保存を finalizing より先に確定する", async () => {
    const { recorder, backend } = fixture();
    const terminalWrite = defer();
    backend.agentRunWriteCheckpoint
      .mockResolvedValueOnce("null")
      .mockImplementationOnce(async () => {
        await terminalWrite.promise;
        return "null";
      });
    expect(await recorder.start(checkpointTurn)).toEqual({
      kind: "recorded",
      runId: "run-1",
    });
    const firstRecording = recorder.recordResponse(first);
    const lastRecording = recorder.recordResponse(last);
    let finalizing: ReturnType<typeof recorder.beginFinalizing>;
    try {
      expect(await firstRecording).toBe("recorded");
      await vi.waitFor(() =>
        expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledTimes(2),
      );
      finalizing = recorder.beginFinalizing(
        turn,
        "completed",
        turn.assistantMessageId,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(backend.agentRunBeginFinalizing).not.toHaveBeenCalled();
    } finally {
      terminalWrite.release();
    }
    expect(await lastRecording).toBe("recorded");
    await finalizing;

    const [{ initialCheckpoint }] = backend.agentRunStart.mock.calls[0] as [
      { initialCheckpoint: { checkpoint: object } },
    ];
    const entry = {
      executionId: response.executionId,
      text: text.content,
      thinkingBlocks: [thinking, secondThinking],
      toolUseIds: ["write-1", "read-1"],
      results: [],
    };
    const batch = {
      ...initialCheckpoint.checkpoint,
      phase: "batch",
      conversation: [entry],
    };
    const terminal = {
      ...batch,
      phase: "terminal",
      conversation: [entry, { ...entry, executionId: "last", toolUseIds: [] }],
    };
    expect(backend.agentRunWriteCheckpoint.mock.calls).toEqual(
      [batch, terminal].map((checkpoint, index) => [
        {
          runId: "run-1",
          step: index + 2,
          checkpoint,
          digest: sha256Hex(canonicalJson(checkpoint)),
        },
      ]),
    );
    const [batchOrder, terminalOrder] =
      backend.agentRunWriteCheckpoint.mock.invocationCallOrder;
    expect(
      backend.agentRunAppendToolCalls.mock.invocationCallOrder[0],
    ).toBeLessThan(batchOrder);
    expect(
      backend.agentRunAddAuditExecutionId.mock.invocationCallOrder[0],
    ).toBeLessThan(terminalOrder);
    expect(terminalOrder).toBeLessThan(
      backend.agentRunBeginFinalizing.mock.invocationCallOrder[0],
    );
  });

  it.each(["中断の予約", "静止開始"])(
    "監査の書込み待ちに%sがあっても、終端の応答を保存する",
    async (scenario) => {
      const { recorder, backend } = fixture();
      const audit = defer();
      backend.agentRunAddAuditExecutionId.mockImplementationOnce(async () => {
        await audit.promise;
        return "null";
      });
      await recorder.start(checkpointTurn);
      const recording = recorder.recordResponse(last);
      let transition: Promise<unknown>;
      try {
        await vi.waitFor(() =>
          expect(backend.agentRunAddAuditExecutionId).toHaveBeenCalledOnce(),
        );
        transition =
          scenario === "中断の予約"
            ? recorder.interruptSender(turn.senderId, "renderer_lost")
            : recorder.quiesce();
      } finally {
        audit.release();
      }
      expect(await recording).toBe("recorded");
      await transition;
      expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          step: 2,
          checkpoint: expect.objectContaining({
            phase: "terminal",
            conversation: [expect.objectContaining({ executionId: "last" })],
          }),
        }),
      );
      if (scenario === "中断の予約") {
        expect(backend.agentRunInterrupt).toHaveBeenCalledOnce();
        expect(
          backend.agentRunWriteCheckpoint.mock.invocationCallOrder[0],
        ).toBeLessThan(backend.agentRunInterrupt.mock.invocationCallOrder[0]);
      }
      expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
    },
  );

  it("中断が失敗して Run が稼働中なら、終端の応答を保存する", async () => {
    const { recorder, backend } = fixture();
    await recorder.start(checkpointTurn);
    backend.agentRunInterrupt.mockRejectedValueOnce(
      new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH"),
    );
    await expect(recorder.interrupt(turn, "renderer_lost")).rejects.toThrow(
      "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
    );
    expect(await recorder.recordResponse(last)).toBe("recorded");
    expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledOnce();
  });

  it("同じ executionId の再記録では応答を足さず step も進めない", async () => {
    const { recorder, backend } = fixture();
    await recorder.start(checkpointTurn);
    expect(await recorder.recordResponse(last)).toBe("recorded");
    expect(await recorder.recordResponse(last)).toBe("recorded");
    expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledOnce();
    expect(
      await recorder.recordResponse({ ...last, executionId: "next" }),
    ).toBe("recorded");
    expect(backend.agentRunWriteCheckpoint).toHaveBeenLastCalledWith(
      expect.objectContaining({
        step: 3,
        checkpoint: expect.objectContaining({
          conversation: [
            expect.objectContaining({ executionId: "last" }),
            expect.objectContaining({ executionId: "next" }),
          ],
        }),
      }),
    );
  });

  it("同じ executionId でツールが違う再送は、欠けた会話を作らず再開不可にする", async () => {
    const { recorder, backend } = fixture();
    await recorder.start(checkpointTurn);
    expect(await recorder.recordResponse(last)).toBe("recorded");
    expect(
      await recorder.recordResponse({
        ...last,
        toolUses: [{ id: "added", name: "create_snippet", input: {} }],
      }),
    ).toBe("recorded");
    expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledOnce();
    expect(backend.agentRunMarkNotResumable).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reason: "checkpoint_write_failed" }),
    );
    await recorder.recordResponse({ ...last, executionId: "next" });
    expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledOnce();
  });

  it.each(["Mastra", "直接開始", "置き換え", "旗が閉じている"])(
    "%s では応答チェックポイントを書かない",
    async (scenario) => {
      const { recorder, backend, disable } = fixture();
      if (scenario === "旗が閉じている") {
        disable();
        expect(await recorder.start(checkpointTurn)).toEqual({
          kind: "not_recording",
        });
        expect(await recorder.recordResponse(first)).toBe("not_recording");
        for (const method of Object.values(backend))
          expect(method).not.toHaveBeenCalled();
        return;
      }
      let start: Parameters<typeof recorder.start>[0] = turn;
      if (scenario === "Mastra")
        start = { ...turn, route: "mastra", mastraMemoryTurn: true };
      if (scenario === "置き換え") {
        const previous = { ...checkpointTurn, operationId: "previous" };
        await recorder.start(previous);
        await recorder.interrupt(previous, "renderer_lost");
        start = { ...turn, supersede: "run-1" };
      }
      expect((await recorder.start(start)).kind).toBe("recorded");
      expect(await recorder.recordResponse(first)).toBe("recorded");
      expect(backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
    },
  );

  it.each([
    "上限超過",
    "Native の上限拒否",
    "Native の例外",
    "再開不可の記録にも失敗",
  ])("%s でも台帳を使え、再開不可の記録を一度だけ試す", async (scenario) => {
    const { recorder, backend, warn } = fixture();
    await recorder.start(checkpointTurn);
    const tooLarge = scenario === "上限超過";
    if (!tooLarge) {
      backend.agentRunWriteCheckpoint.mockRejectedValueOnce(
        new Error(
          [
            scenario === "Native の上限拒否"
              ? "AGENT_RUN_CHECKPOINT_TOO_LARGE"
              : "保存エラー",
            text.content,
            thinking.content,
            thinking.signature,
          ].join(" "),
        ),
      );
    }
    if (scenario === "再開不可の記録にも失敗")
      backend.agentRunMarkNotResumable.mockRejectedValueOnce(
        new Error(text.content),
      );
    const input = tooLarge
      ? {
          ...first,
          responseBlocks: [
            {
              ...text,
              content: "あ".repeat(
                Math.ceil(
                  deriveCheckpointByteCap(
                    checkpointTurn.w0.limits.tokenBudget,
                  ) / 3,
                ),
              ),
            },
          ],
        }
      : first;
    expect(await recorder.recordResponse(input)).toBe("recorded");
    expect(recorder.resolveRun(resolveInput)).toMatchObject({
      kind: "recorded",
    });
    expect(await recorder.recordResponse(last)).toBe("recorded");
    expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledTimes(
      tooLarge ? 0 : 1,
    );
    expect(backend.agentRunMarkNotResumable).toHaveBeenCalledExactlyOnceWith({
      runId: "run-1",
      expectedStatus: "running",
      reason: "checkpoint_write_failed",
    });
    const log = JSON.stringify(warn.mock.calls);
    for (const value of [text.content, thinking.content, thinking.signature])
      expect(log).not.toContain(value);
  });

  it.each([
    ["中断の予約", "AGENT_RUN_CHECKPOINT_TOO_LARGE"],
    ["中断の予約", "AGENT_RUN_CHECKPOINT_INVALID"],
    ["中断の予約", "保存エラー"],
    ["静止開始", "AGENT_RUN_CHECKPOINT_TOO_LARGE"],
  ])(
    "%s中に Native が %s を返したら再開不可にする",
    async (scenario, error) => {
      const { recorder, backend } = fixture();
      await recorder.start(checkpointTurn);
      let transition: Promise<unknown> | undefined;
      backend.agentRunWriteCheckpoint.mockImplementationOnce(async () => {
        transition =
          scenario === "中断の予約"
            ? recorder.interrupt(turn, "renderer_lost")
            : recorder.quiesce();
        throw new Error(error);
      });
      expect(await recorder.recordResponse(last)).toBe("recorded");
      await transition;
      expect(backend.agentRunMarkNotResumable).toHaveBeenCalledExactlyOnceWith({
        runId: "run-1",
        expectedStatus: "running",
        reason: "checkpoint_write_failed",
      });
      if (scenario === "中断の予約") {
        expect(backend.agentRunInterrupt).toHaveBeenCalledOnce();
        expect(
          backend.agentRunMarkNotResumable.mock.invocationCallOrder[0],
        ).toBeLessThan(backend.agentRunInterrupt.mock.invocationCallOrder[0]);
      }
    },
  );

  it.each([
    "abort",
    "中断済み",
    "workspace 失効",
    "Native の workspace 切替拒否",
    "Native の取消し符号",
    "Native 側で終端済み",
  ])("%s をチェックポイントの失敗に数えない", async (scenario) => {
    const { recorder, backend } = fixture();
    await recorder.start(checkpointTurn);
    backend.agentRunWriteCheckpoint.mockImplementationOnce(async () => {
      if (scenario === "abort")
        throw new DOMException(text.content, "AbortError");
      if (scenario === "Native の workspace 切替拒否")
        throw new Error("WORKSPACE_SWITCHING: workspace is switching");
      if (scenario === "Native の取消し符号")
        throw new Error("AGENT_RUN_CHECKPOINT_CANCELLED");
      if (scenario === "Native 側で終端済み")
        throw new Error("AGENT_RUN_TERMINAL");
      recorder.forgetAll();
      return "null";
    });
    if (scenario === "中断済み")
      await recorder.interrupt(turn, "renderer_lost");
    expect(await recorder.recordResponse(last)).toBe("recorded");
    expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledTimes(
      scenario === "中断済み" ? 0 : 1,
    );
    expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
  });

  it.each([
    "AGENT_RUN_CHECKPOINT_STEP_MISMATCH",
    "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
  ])(
    "%s は状態を読み直し、非 active を確認できたときだけ失敗に数えない",
    async (code) => {
      const { recorder, backend, rows } = fixture();
      await recorder.start(checkpointTurn);
      backend.agentRunWriteCheckpoint
        .mockImplementationOnce(async () => {
          rows.set("run-1", { ...rows.get("run-1")!, status: "interrupted" });
          throw new Error(code);
        })
        .mockImplementationOnce(async () => {
          rows.set("run-2", { ...rows.get("run-2")!, status: "waiting_user" });
          throw new Error(code);
        });
      expect(await recorder.recordResponse(last)).toBe("recorded");
      expect(backend.agentRunGetStatus).toHaveBeenCalledExactlyOnceWith({
        runId: "run-1",
      });
      expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();

      await recorder.start({
        ...checkpointTurn,
        operationId: "next",
        chatSessionId: "next",
      });
      expect(
        await recorder.recordResponse({ ...last, operationId: "next" }),
      ).toBe("recorded");
      expect(backend.agentRunGetStatus).toHaveBeenLastCalledWith({
        runId: "run-2",
      });
      expect(backend.agentRunMarkNotResumable).toHaveBeenCalledExactlyOnceWith({
        runId: "run-2",
        expectedStatus: "waiting_user",
        reason: "checkpoint_write_failed",
      });
    },
  );
});

describe("途中経過のチェックポイント", () => {
  const batch = {
    ...response,
    toolUses: [
      { id: "ask", name: "ask_user", input: {} },
      { id: "search", name: "search_events", input: {} },
      { id: "ask-next", name: "ask_user", input: {} },
    ],
  };
  const question = {
    kind: "question",
    toolUseId: "ask",
    spec: {
      questions: [
        { question: "質問", kind: "text", options: [], allowFreeText: true },
      ],
    },
  } satisfies AgentRunCheckpointCut;
  const answer = {
    kind: "tool_result",
    toolUseId: "ask",
    content: "回答\ud800",
    summary: "要約\udc00",
    isError: false,
    tokensUsed: 3,
  } satisfies AgentRunCheckpointCut;
  const exposureItem = {
    entryId: "entry",
    entryVersion: 1,
    appliedPhases: [{ phaseId: "phase", phaseVersion: 2 }],
    released: false,
  };
  const injection = {
    kind: "injection" as const,
    items: [exposureItem],
    unrecorded: false,
  };
  const search = {
    ...answer,
    toolUseId: "search",
    content: JSON.stringify({
      chronicleIr: {
        items: [{ statement: "非保存の記述", quote: "非保存の引用" }],
      },
    }),
    summary: "1 件",
  };
  const counters: AgentRunCheckpointCounters = {
    totalCalls: 2,
    userQuestionCalls: 3,
    totalTokens: 10,
    limitMessageInserted: true,
    limitReason: "limit_calls",
    research: { callCount: 5 },
    uiOperations: { attempts: 6 },
    ir: { calls: 7, chars: 8 },
    tokensIn: 9,
    tokensOut: 10,
    cost: 11,
  };
  const count = (
    changes: Partial<AgentRunCheckpointCounters> = {},
  ): AgentRunCheckpointCut => ({
    kind: "counters",
    counters: { ...counters, ...changes },
  });

  async function startBatch() {
    const f = fixture();
    await f.recorder.start(checkpointTurn);
    expect(await f.recorder.recordResponse(batch)).toBe("recorded");
    return f;
  }

  it.each([
    { totalCalls: 1, userQuestionCalls: 3, accepted: false },
    { totalCalls: 2, userQuestionCalls: 2, accepted: false },
    { totalCalls: 2, userQuestionCalls: 3, accepted: true },
  ])(
    "台帳で adopt した回の結果と計数を照合する（%j）",
    async ({ totalCalls, userQuestionCalls, accepted }) => {
      const live = await startBatch();
      for (const cut of [
        answer,
        search,
        { ...answer, toolUseId: "ask-next" },
        count({ totalCalls: 1, userQuestionCalls: 2 }),
      ]) {
        expect(await live.recorder.recordCheckpointCut(turn, cut)).toBe(
          "recorded",
        );
      }
      expect(
        await live.recorder.recordResponse({
          ...batch,
          executionId: "last",
          toolUses: batch.toolUses.slice(0, 2),
        }),
      ).toBe("recorded");
      const { runId, step, checkpoint } = live.backend.agentRunWriteCheckpoint
        .mock.lastCall![0] as {
        runId: string;
        step: number;
        checkpoint: AgentRunCheckpointV1;
      };
      expect(checkpoint.conversation.at(-1)?.executionId).toBe("last");
      const ledger = live.backend.agentRunAppendToolCalls.mock.calls.flatMap(
        ([payload]) => (payload as { entries: AgentRunLedgerEntry[] }).entries,
      );
      const resumed = fixture();
      onTestFinished(() => resumed.recorder.forgetAll());
      const resumedTurn = { ...turn, operationId: "resumed" };
      const expectedVersion = 1;
      resumed.rows.set(runId, {
        ...live.rows.get(runId)!,
        version: expectedVersion + 1,
      });
      resumed.recorder
        .openInterruptedRun()
        .adoptResume(
          { ...resumedTurn, runId, expectedVersion, requestId: "request" },
          "fingerprint",
          { value: checkpoint, step },
          performance.now(),
          turn,
          ledger,
        );
      expect(await resumed.recorder.acknowledgeResume(resumedTurn, true)).toBe(
        true,
      );
      resumed.backend.agentRunWriteCheckpoint.mockClear();

      const batches: (checkpointModule.AgentRunCheckpointBatch | undefined)[] =
        [];
      const buildCut = checkpointModule.buildAgentRunCutCheckpoint;
      const cutBuilder = vi
        .spyOn(checkpointModule, "buildAgentRunCutCheckpoint")
        .mockImplementation((value, currentBatch, cut) => {
          batches.push(structuredClone(currentBatch));
          return buildCut(value, currentBatch, cut);
        });
      onTestFinished(() => {
        cutBuilder.mockRestore();
      });
      await live.recorder.recordCheckpointCut(turn, search);
      expect(
        await resumed.recorder.recordCheckpointCut(resumedTurn, search),
      ).toBe("recorded");
      expect(batches[0]).toBeDefined();
      expect(batches[1]).toStrictEqual(batches[0]);
      expect(
        resumed.backend.agentRunWriteCheckpoint,
      ).toHaveBeenCalledExactlyOnceWith({
        ...(live.backend.agentRunWriteCheckpoint.mock.lastCall![0] as object),
        step: step + 2,
      });
      expect(
        await resumed.recorder.recordCheckpointCut(resumedTurn, answer),
      ).toBe("recorded");
      expect(resumed.backend.agentRunWriteCheckpoint).toHaveBeenCalledTimes(2);

      resumed.backend.agentRunWriteCheckpoint.mockClear();
      expect(
        await resumed.recorder.recordCheckpointCut(
          resumedTurn,
          count({ totalCalls, userQuestionCalls }),
        ),
      ).toBe(accepted ? "recorded" : "unrecorded");
      if (accepted) {
        expect(resumed.backend.agentRunWriteCheckpoint).toHaveBeenCalledOnce();
        expect(resumed.backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
      } else {
        expect(resumed.backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
        expect(
          resumed.backend.agentRunMarkNotResumable,
        ).toHaveBeenCalledExactlyOnceWith({
          runId,
          expectedStatus: "running",
          reason: "checkpoint_write_failed",
        });
      }
    },
  );

  it("注入の書込み失敗は unrecorded を返し、再開不可にする", async () => {
    const { recorder, backend } = fixture();
    await recorder.start(checkpointTurn);
    backend.agentRunWriteCheckpoint.mockRejectedValueOnce(new Error("failure"));
    expect(await recorder.recordCheckpointCut(turn, injection)).toBe(
      "unrecorded",
    );
    expect(backend.agentRunMarkNotResumable).toHaveBeenCalledExactlyOnceWith({
      runId: "run-1",
      expectedStatus: "running",
      reason: "checkpoint_write_failed",
    });
  });

  it("注入・結果の再送と回答済みの質問は、書き直さず recorded を返す", async () => {
    const { recorder, backend } = await startBatch();
    for (const cut of [injection, question, answer]) {
      expect(await recorder.recordCheckpointCut(turn, cut)).toBe("recorded");
    }
    backend.agentRunWriteCheckpoint.mockClear();
    for (const cut of [injection, answer, question]) {
      expect(await recorder.recordCheckpointCut(turn, cut)).toBe("recorded");
    }
    expect(backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
    expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
  });

  it("応答前から注入の和集合と欠けた印を保存し、再送で step を進めない", async () => {
    const { recorder, backend } = fixture();
    await recorder.start(checkpointTurn);
    const variants = [
      { ...exposureItem, entryId: "other" },
      { ...exposureItem, entryVersion: 2 },
      { ...exposureItem, appliedPhases: [] },
      { ...exposureItem, released: true },
    ];
    for (const cut of [
      { ...injection, items: [] },
      { ...injection, items: [exposureItem, exposureItem] },
      { ...injection, items: [...variants, exposureItem] },
      { ...injection, items: [], unrecorded: true },
      { ...injection, items: [...variants].reverse() },
    ]) {
      expect(await recorder.recordCheckpointCut(turn, cut)).toBe("recorded");
    }
    expect(
      backend.agentRunWriteCheckpoint.mock.calls.map(([write]) => write),
    ).toMatchObject([
      {
        step: 2,
        checkpoint: {
          conversation: [],
          injection: { items: [], unrecorded: false },
        },
      },
      {
        step: 3,
        checkpoint: {
          conversation: [],
          injection: { items: [exposureItem], unrecorded: false },
        },
      },
      {
        step: 4,
        checkpoint: {
          conversation: [],
          injection: { items: [exposureItem, ...variants], unrecorded: false },
        },
      },
      {
        step: 5,
        checkpoint: {
          conversation: [],
          injection: { items: [exposureItem, ...variants], unrecorded: true },
        },
      },
    ]);
    expect(await recorder.recordResponse(batch)).toBe("recorded");
    expect(backend.agentRunWriteCheckpoint).toHaveBeenLastCalledWith(
      expect.objectContaining({
        step: 6,
        checkpoint: expect.objectContaining({
          injection: { items: [exposureItem, ...variants], unrecorded: true },
        }),
      }),
    );
    expect(await recorder.recordCheckpointCut(turn, search)).toBe("recorded");
    expect(backend.agentRunWriteCheckpoint).toHaveBeenLastCalledWith(
      expect.objectContaining({
        step: 7,
        checkpoint: expect.objectContaining({
          injection: { items: [exposureItem, ...variants], unrecorded: true },
        }),
      }),
    );
    expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
  });

  it("結果の basis と露出の欄なし・空・ありを区別して保存する", async () => {
    const { recorder, backend } = await startBatch();
    const basis = [
      { sourceKind: "codex_entry", sourceId: "entry", version: "1" },
    ] as const;
    const last = {
      ...answer,
      toolUseId: "ask-next",
      basis: [...basis],
      exposure: [exposureItem],
    };
    for (const cut of [
      search,
      { ...answer, basis: [], exposure: [] },
      last,
      last,
    ]) {
      expect(await recorder.recordCheckpointCut(turn, cut)).toBe("recorded");
    }
    expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledTimes(4);
    const write = backend.agentRunWriteCheckpoint.mock.lastCall?.[0] as
      | { checkpoint: AgentRunCheckpointV1 }
      | undefined;
    const saved = write?.checkpoint;
    expect(saved).not.toHaveProperty("injection");
    const results = saved?.conversation[0].results;
    expect(results?.[0]).not.toHaveProperty("basis");
    expect(results?.[0]).not.toHaveProperty("exposure");
    expect(results?.[1]).toMatchObject({ basis: [], exposure: [] });
    expect(results?.[2]).toMatchObject({ basis, exposure: [exposureItem] });
    expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
  });

  it.each([
    { label: "中断なし", resume: false },
    { label: "バッチの途中から再開", resume: true },
  ])(
    "agent loop の応答と途中経過をすべて記録する ($label)",
    async ({ resume }) => {
      const { recorder, backend } = fixture();
      await recorder.start({
        ...checkpointTurn,
        w0: { ...checkpointTurn.w0, limits: loopCheckpoint.limits },
      });
      async function recordCuts(
        cuts: (typeof loopCheckpoint.turns)[number]["cuts"],
      ) {
        for (const cut of cuts) {
          if (
            cut.kind === "tool_result" &&
            cut.toolUseId === question.toolUseId
          ) {
            expect(await recorder.recordCheckpointCut(turn, question)).toBe(
              "recorded",
            );
          }
          const request = parseAgentRunCheckpointRequest({
            operationId: turn.operationId,
            projectId: turn.projectId,
            expectedWorkspacePath: "/workspace",
            cut:
              cut.kind === "counters"
                ? {
                    kind: cut.kind,
                    counters: {
                      ...cut.counters,
                      research: { callCount: 0 },
                      uiOperations: { attempts: 0 },
                      ir: { calls: 0, chars: 0 },
                    },
                  }
                : cut,
          });
          if (!request)
            throw new Error("agent loop の cut が wire の形式に合わない");
          expect(await recorder.recordCheckpointCut(turn, request.cut)).toBe(
            "recorded",
          );
        }
      }
      let writes = 0;
      for (const [index, item] of loopCheckpoint.turns.entries()) {
        expect(
          await recorder.recordResponse({
            ...response,
            executionId: `loop-${index}`,
            toolUses: item.toolUses,
            responseBlocks: [
              { type: "text", content: item.text },
              ...item.thinkingBlocks.map(({ thinking, signature }) => ({
                type: "thinking",
                content: thinking,
                signature,
              })),
            ],
          }),
        ).toBe("recorded");
        writes += 1 + item.cuts.length;
        if (item.toolUses.some(({ id }) => id === question.toolUseId)) writes++;
        if (resume && index === loopCheckpoint.resumeAfter.turnIndex) {
          const { cutCount } = loopCheckpoint.resumeAfter;
          await recordCuts(item.cuts.slice(0, cutCount));
          expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledTimes(
            writes - item.cuts.length + cutCount,
          );
          await recordCuts(item.cuts.slice(cutCount));
        } else {
          await recordCuts(item.cuts);
        }
      }
      expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledTimes(writes);
      expect(backend.agentRunWriteCheckpoint).toHaveBeenLastCalledWith(
        expect.objectContaining({
          checkpoint: expect.objectContaining({ phase: "terminal" }),
        }),
      );
      expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
    },
  );

  it("W1 と同じ列で質問、回答、結果、計数を書き、再送では step を進めない", async () => {
    const { recorder, backend } = fixture();
    const w1 = defer();
    backend.agentRunWriteCheckpoint.mockImplementationOnce(async () => {
      await w1.promise;
      return "null";
    });
    await recorder.start(checkpointTurn);
    const recording = recorder.recordResponse(batch);
    await vi.waitFor(() =>
      expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledOnce(),
    );
    const pending = recorder.recordCheckpointCut(turn, question);
    w1.release();
    expect(await recording).toBe("recorded");
    expect(await pending).toBe("recorded");
    for (const cut of [
      question,
      {
        ...question,
        spec: {
          questions: [{ ...question.spec.questions[0], header: undefined }],
        },
      },
      search,
      search,
      answer,
      answer,
      question,
      { ...answer, toolUseId: "ask-next" },
      count(),
    ]) {
      expect(await recorder.recordCheckpointCut(turn, cut)).toBe("recorded");
    }
    const writes = backend.agentRunWriteCheckpoint.mock.calls.map(
      ([write]) => write,
    );
    expect(writes).toMatchObject([
      { step: 2, checkpoint: { phase: "batch", question: null } },
      {
        step: 3,
        checkpoint: {
          phase: "question",
          question: { toolUseId: question.toolUseId, spec: question.spec },
        },
      },
      {
        step: 4,
        checkpoint: {
          phase: "question",
          question: { toolUseId: question.toolUseId, spec: question.spec },
        },
      },
      { step: 5, checkpoint: { phase: "batch", question: null } },
      { step: 6, checkpoint: { phase: "batch", question: null } },
      {
        step: 7,
        checkpoint: {
          phase: "awaiting_response",
          question: null,
          counters,
          conversation: [
            {
              toolUseIds: ["ask", "search", "ask-next"],
              results: [
                {
                  toolUseId: "search",
                  contentOmitted: true,
                  summary: "1 件",
                  isError: false,
                  tokensUsed: 3,
                },
                {
                  toolUseId: "ask",
                  content: "回答�",
                  summary: "要約�",
                  isError: false,
                  tokensUsed: 3,
                },
                { toolUseId: "ask-next", content: "回答�" },
              ],
            },
          ],
        },
      },
    ]);
    const payload = JSON.stringify(writes);
    expect(payload).not.toContain("非保存の記述");
    expect(payload).not.toContain("非保存の引用");
    expect(payload).not.toContain("chronicleIr");
    expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
  });

  it("次の応答で質問を消し、終端の計数を保存しても phase を維持する", async () => {
    const { recorder, backend } = await startBatch();
    expect(await recorder.recordCheckpointCut(turn, question)).toBe("recorded");
    expect(
      await recorder.recordResponse({
        ...batch,
        executionId: "last",
        toolUses: [],
      }),
    ).toBe("recorded");
    expect(await recorder.recordCheckpointCut(turn, count())).toBe("recorded");
    expect(backend.agentRunWriteCheckpoint).toHaveBeenLastCalledWith(
      expect.objectContaining({
        step: 5,
        checkpoint: expect.objectContaining({
          phase: "terminal",
          question: null,
          counters,
        }),
      }),
    );
  });

  const otherQuestion: AgentRunCheckpointCut = {
    ...question,
    spec: {
      questions: [{ ...question.spec.questions[0], question: "別の質問" }],
    },
  };
  it.each([
    ["未知の結果 ID", [], { ...answer, toolUseId: "unknown" }],
    ["内容が違う結果の再送", [answer], { ...answer, content: "別の回答" }],
    ["basis が違う結果の再送", [answer], { ...answer, basis: [] }],
    ["露出が違う結果の再送", [answer], { ...answer, exposure: [] }],
    [
      "省いた本文が違う結果の再送",
      [search],
      { ...search, content: "別の本文" },
    ],
    ["未知の質問 ID", [], { ...question, toolUseId: "unknown" }],
    ["質問を出さない tool", [], { ...question, toolUseId: "search" }],
    ["別の質問", [question], { ...question, toolUseId: "ask-next" }],
    ["同じ ID に異なる質問", [question], otherQuestion],
    ["そろわない結果", [answer, search], count()],
    [
      "byte 上限を超えた結果",
      [],
      {
        ...answer,
        content: "x".repeat(
          deriveCheckpointByteCap(checkpointTurn.w0.limits.tokenBudget),
        ),
      },
    ],
  ] as const)(
    "%s では再開不可を記録し、後続の checkpoint を書かない",
    async (_name, previous, cut) => {
      const { recorder, backend } = await startBatch();
      for (const item of previous) {
        expect(await recorder.recordCheckpointCut(turn, item)).toBe("recorded");
      }
      backend.agentRunWriteCheckpoint.mockClear();
      expect(await recorder.recordCheckpointCut(turn, cut)).toBe("unrecorded");
      expect(backend.agentRunMarkNotResumable).toHaveBeenCalledExactlyOnceWith({
        runId: "run-1",
        expectedStatus: "running",
        reason: "checkpoint_write_failed",
      });
      expect(await recorder.recordCheckpointCut(turn, answer)).toBe(
        "unrecorded",
      );
      expect(
        await recorder.recordResponse({
          ...batch,
          executionId: "last",
          toolUses: [],
        }),
      ).toBe("recorded");
      expect(backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["totalCalls", { totalCalls: 1 }],
    ["userQuestionCalls", { userQuestionCalls: 2 }],
    ["totalTokens", { totalTokens: 9 }],
    ["limitMessageInserted", { limitMessageInserted: false }],
    ["limitReason", { limitReason: null }],
    ["research.callCount", { research: { callCount: 4 } }],
    ["uiOperations.attempts", { uiOperations: { attempts: 5 } }],
    ["ir.calls", { ir: { ...counters.ir, calls: 6 } }],
    ["ir.chars", { ir: { ...counters.ir, chars: 7 } }],
    ["tokensIn", { tokensIn: null }],
    ["tokensOut", { tokensOut: 9 }],
    ["cost", { cost: 10 }],
  ] satisfies [string, Partial<AgentRunCheckpointCounters>][])(
    "%s が減った計数は書かない",
    async (_name, changes) => {
      const { recorder, backend } = await startBatch();
      for (const cut of [
        answer,
        search,
        { ...answer, toolUseId: "ask-next" },
        count(),
      ]) {
        expect(await recorder.recordCheckpointCut(turn, cut)).toBe("recorded");
      }
      backend.agentRunWriteCheckpoint.mockClear();
      expect(await recorder.recordCheckpointCut(turn, count(changes))).toBe(
        "unrecorded",
      );
      expect(backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
      expect(backend.agentRunMarkNotResumable).toHaveBeenCalledOnce();
    },
  );

  it.each([{ totalCalls: 0 }, { userQuestionCalls: 1 }])(
    "前の応答も含めた tool_use の数を下回る計数は書かない（%j）",
    async (changes) => {
      const { backend, recorder } = await startBatch();
      for (const cut of [
        answer,
        search,
        { ...answer, toolUseId: "ask-next" },
      ]) {
        expect(await recorder.recordCheckpointCut(turn, cut)).toBe("recorded");
      }
      expect(
        await recorder.recordResponse({
          ...batch,
          executionId: "last",
          toolUses: [],
        }),
      ).toBe("recorded");
      backend.agentRunWriteCheckpoint.mockClear();
      expect(await recorder.recordCheckpointCut(turn, count(changes))).toBe(
        "unrecorded",
      );
      expect(backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
      expect(backend.agentRunMarkNotResumable).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["前の応答", "search"],
    ["名前が曖昧な呼出し", "read"],
  ])("%s の ID への本文は保存しない", async (_name, toolUseId) => {
    const { recorder, backend } = await startBatch();
    expect(
      await recorder.recordResponse({
        ...batch,
        executionId: "next",
        toolUses: [
          { id: "read", name: "search_events", input: {} },
          { id: "read", name: "get_scene", input: {} },
        ],
      }),
    ).toBe("marked_not_resumable");
    backend.agentRunMarkNotResumable.mockClear();
    backend.agentRunWriteCheckpoint.mockClear();
    expect(
      await recorder.recordCheckpointCut(turn, { ...search, toolUseId }),
    ).toBe("unrecorded");
    expect(backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
    expect(backend.agentRunMarkNotResumable).toHaveBeenCalledExactlyOnceWith({
      runId: "run-1",
      expectedStatus: "running",
      reason: "checkpoint_write_failed",
    });
  });

  it("列に入った後で静止が始まれば、途中経過は書かない", async () => {
    const { recorder, backend } = fixture();
    const w1 = defer();
    backend.agentRunWriteCheckpoint.mockImplementationOnce(async () => {
      await w1.promise;
      return "null";
    });
    await recorder.start(checkpointTurn);
    const recording = recorder.recordResponse(batch);
    await vi.waitFor(() =>
      expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledOnce(),
    );
    const pending = recorder.recordCheckpointCut(turn, question);
    const quiescing = recorder.quiesce();
    w1.release();
    expect(await recording).toBe("recorded");
    expect(await pending).toBe("unrecorded");
    await quiescing;
    expect(backend.agentRunWriteCheckpoint).toHaveBeenCalledOnce();
    expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
  });

  it.each([
    ["旗が閉じた", "not_recording"],
    ["静止中", "unrecorded"],
    ["Run がない", "unrecorded"],
    ["project が違う", "unrecorded"],
    ["終端済み", "unrecorded"],
    ["checkpoint がない", "unrecorded"],
  ] as const)("%s ときは Native に触れない", async (scenario, expected) => {
    const { backend, recorder, disable } = fixture();
    if (scenario !== "Run がない")
      await recorder.start(
        scenario === "checkpoint がない" ? turn : checkpointTurn,
      );
    if (scenario === "終端済み")
      await recorder.finishWithoutMessages(turn, "user_stop");
    if (scenario === "静止中") await recorder.quiesce();
    if (scenario === "旗が閉じた") disable();
    for (const method of Object.values(backend)) method.mockClear();
    const key =
      scenario === "project が違う" ? { ...turn, projectId: "other" } : turn;
    expect(await recorder.recordCheckpointCut(key, question)).toBe(expected);
    expect(
      await recorder.recordCheckpointCut(key, { ...injection, items: [] }),
    ).toBe(expected);
    for (const method of Object.values(backend))
      expect(method).not.toHaveBeenCalled();
  });

  it.each([
    ["AGENT_RUN_CHECKPOINT_CANCELLED", false, false],
    ["AGENT_RUN_TERMINAL", false, false],
    ["WORKSPACE_SWITCHING: private path", false, false],
    ["AGENT_RUN_VERSION_OR_STATUS_MISMATCH", true, true],
    ["AGENT_RUN_CHECKPOINT_STEP_MISMATCH", true, true],
    ["AGENT_RUN_VERSION_OR_STATUS_MISMATCH", true, false, "interrupted"],
    ["private Native failure", false, true],
  ] as const)(
    "途中経過の Native エラー %s は W1 と同じ扱いにする（照合 %s、印 %s、状態 %s）",
    async (code, read, mark, status?: AgentRunState["status"]) => {
      const { recorder, backend, rows, warn } = await startBatch();
      rows.set("run-1", { ...rows.get("run-1")!, status: status ?? "running" });
      backend.agentRunWriteCheckpoint.mockRejectedValueOnce(new Error(code));
      expect(await recorder.recordCheckpointCut(turn, answer)).toBe(
        "unrecorded",
      );
      expect(backend.agentRunGetStatus).toHaveBeenCalledTimes(Number(read));
      expect(backend.agentRunMarkNotResumable).toHaveBeenCalledTimes(
        Number(mark),
      );
      // W1 と同じく runId とコードだけを残し、Native の文言や本文は出さない。
      for (const [line] of warn.mock.calls)
        expect(line).toMatch(/^run-1 [A-Z_]+$/u);
    },
  );
});

describe("AgentRun recorder", () => {
  describe("workspace recovery", () => {
    const input = { minActivityAgeSecs: 30 };
    const complete = {
      userMessageComplete: true,
      assistantMessageComplete: true,
    };
    const partial = { ...complete, assistantMessageComplete: false };
    const finalizing = ["foreign-1", "foreign-2", "owned"].map(
      (runId, index) => ({
        runId,
        targetStatus: "completed",
        targetReason: "completed",
        originUserMessageId: `${runId}-user`,
        originAssistantMessageId: `${runId}-assistant`,
        version: index + 4,
        ownedByCaller: runId === "owned",
      }),
    );

    function recoveryFixture(read?: Parameters<typeof fixture>[0]) {
      const setup = fixture(read);
      setup.backend.agentRunListFinalizing.mockResolvedValue(
        JSON.stringify(finalizing),
      );
      for (const { runId, version, ownedByCaller } of finalizing) {
        setup.rows.set(runId, {
          runId,
          projectId: `${runId}-project`,
          chatSessionId: `${runId}-chat`,
          version,
          status: "finalizing",
          ownedByCaller,
        });
      }
      return setup;
    }

    it("makes no Native call with the flag closed", async () => {
      const { backend, recorder, disable } = recoveryFixture();
      disable();
      expect(await recorder.recoverWorkspace(input)).toEqual({
        kind: "skipped",
        reason: "not_recording",
      });
      for (const method of Object.values(backend))
        expect(method).not.toHaveBeenCalled();
    });

    it("passes complete and partial evidence for foreign Runs only", async () => {
      const read = vi
        .fn(async () => complete)
        .mockResolvedValueOnce(complete)
        .mockResolvedValueOnce(partial);
      const { backend, recorder, rows } = recoveryFixture(read);
      // Recovery evidence is bound to the version from the finalizing list.
      const status = rows.get("foreign-2")!;
      rows.set(status.runId, { ...status, version: status.version + 1 });

      await recorder.recoverWorkspace(input);

      expect(backend.agentRunListFinalizing).toHaveBeenCalledExactlyOnceWith(
        {},
      );
      expect(backend.agentRunGetStatus.mock.calls).toEqual([
        [{ runId: "foreign-1" }],
        [{ runId: "foreign-2" }],
      ]);
      expect(read.mock.calls).toEqual([
        [
          {
            projectId: "foreign-1-project",
            chatSessionId: "foreign-1-chat",
            userMessageId: "foreign-1-user",
            assistantMessageId: "foreign-1-assistant",
          },
        ],
        [
          {
            projectId: "foreign-2-project",
            chatSessionId: "foreign-2-chat",
            userMessageId: "foreign-2-user",
            assistantMessageId: "foreign-2-assistant",
          },
        ],
      ]);
      expect(backend.agentRunRecover).toHaveBeenCalledExactlyOnceWith({
        ...input,
        finalizingEvidence: [
          { runId: "foreign-1", version: 4, ...complete },
          { runId: "foreign-2", version: 5, ...partial },
        ],
      });
    });

    it.each([
      [
        "a reader exception",
        () => Promise.reject(new Error("private read error")),
      ],
      [
        "non-boolean evidence",
        async (): Promise<unknown> => ({
          ...complete,
          assistantMessageComplete: "false",
        }),
      ],
      [
        "a missing boolean",
        async (): Promise<unknown> => ({ assistantMessageComplete: true }),
      ],
      ["a null result", async (): Promise<unknown> => null],
    ] as const)(
      "omits evidence after %s and keeps other evidence",
      async (_name, badRead) => {
        const read = vi
          .fn<NonNullable<Parameters<typeof fixture>[0]>>()
          .mockImplementationOnce(
            badRead as NonNullable<Parameters<typeof fixture>[0]>,
          )
          .mockResolvedValue(complete);
        const { backend, recorder } = recoveryFixture(read);

        await recorder.recoverWorkspace(input);

        expect(backend.agentRunRecover).toHaveBeenCalledExactlyOnceWith({
          ...input,
          finalizingEvidence: [{ runId: "foreign-2", version: 5, ...complete }],
        });
      },
    );

    it("recovers without finalizing evidence when the reader is absent", async () => {
      const { backend, recorder } = recoveryFixture();
      await recorder.recoverWorkspace(input);
      expect(backend.agentRunRecover).toHaveBeenCalledExactlyOnceWith({
        ...input,
        finalizingEvidence: [],
      });
    });

    it("omits evidence for a Run with no status", async () => {
      const read = vi.fn(async () => complete);
      const { backend, recorder, rows } = recoveryFixture(read);
      rows.delete("foreign-1");

      await recorder.recoverWorkspace(input);

      expect(read).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          projectId: "foreign-2-project",
        }),
      );
      expect(backend.agentRunRecover).toHaveBeenCalledExactlyOnceWith({
        ...input,
        finalizingEvidence: [{ runId: "foreign-2", version: 5, ...complete }],
      });
    });

    it("aggregates Native outcomes and counts owner errors", async () => {
      const { backend, recorder } = recoveryFixture();
      backend.agentRunRecover.mockResolvedValueOnce(
        JSON.stringify([
          {
            outcome: "recovered",
            results: [
              { runId: "interrupted-run", version: 2, outcome: "interrupted" },
              {
                runId: "finalized-run",
                version: 5,
                outcome: "finalized",
                status: "completed",
              },
            ],
          },
          { outcome: "failed", reason: "AGENT_RUN_OWNER_RECOVERY_FAILED" },
          {
            outcome: "recovered",
            results: [
              {
                runId: "stopped-run",
                version: 6,
                outcome: "needs_stop_message_replay",
              },
              {
                runId: "unreadable-run",
                version: 7,
                outcome: "skipped",
                reason: "AGENT_RUN_FINALIZING_EVIDENCE_MISSING",
              },
            ],
          },
          { outcome: "failed", reason: "AGENT_RUN_OWNER_RECOVERY_FAILED" },
        ]),
      );

      expect(await recorder.recoverWorkspace(input)).toEqual({
        kind: "done",
        results: [
          { runId: "interrupted-run", outcome: "interrupted" },
          { runId: "finalized-run", outcome: "finalized" },
          { runId: "stopped-run", outcome: "needs_stop_message_replay" },
          { runId: "unreadable-run", outcome: "skipped" },
        ],
        ownLeftovers: [],
        ownerFailures: 2,
      });
    });

    it.each([
      ["agentRunListFinalizing", 0, 0],
      ["agentRunGetStatus", 0, 0],
      ["readTurnPersistence", 1, 0],
      ["agentRunRecover", 2, 1],
    ] as const)(
      "discards recovery when the workspace changes during %s",
      async (step, reads, recoveries) => {
        const entered = defer();
        const pending = defer();
        const pause = async () => {
          entered.release();
          await pending.promise;
        };
        const read = vi.fn(async () => complete);
        const { backend, recorder } = recoveryFixture(read);
        if (step === "readTurnPersistence") {
          read.mockImplementationOnce(async () => {
            await pause();
            return complete;
          });
        } else {
          const method = backend[step];
          const reply = method.getMockImplementation()!;
          method.mockImplementationOnce(async (payload) => {
            const result = await reply(payload);
            await pause();
            return result;
          });
        }

        const recovery = recorder.recoverWorkspace(input);
        await Promise.race([entered.promise, recovery]);
        recorder.forgetAll();
        pending.release();

        expect(await recovery).toEqual({
          kind: "skipped",
          reason: "workspace_changed",
        });
        expect(read).toHaveBeenCalledTimes(reads);
        expect(backend.agentRunRecover).toHaveBeenCalledTimes(recoveries);
      },
    );

    it.each([
      {
        label: "a leading known code",
        step: "agentRunListFinalizing",
        prefix: "AGENT_RUN_OWNER_LOCK_BUSY ",
        code: "AGENT_RUN_OWNER_LOCK_BUSY",
      },
      {
        label: "an unknown code",
        step: "agentRunGetStatus",
        prefix: "AGENT_RUN_UNRECOGNIZED AGENT_RUN_NOT_FOUND ",
        code: "AGENT_RUN_RECOVERY_FAILED",
      },
      {
        label: "private text",
        step: "agentRunRecover",
        prefix: "IO error AGENT_RUN_OWNER_LOCK_BUSY ",
        code: "AGENT_RUN_RECOVERY_FAILED",
      },
    ] as const)(
      "sanitizes Native errors with $label",
      async ({ step, prefix, code }) => {
        const { backend, recorder, warn } = recoveryFixture(
          async () => complete,
        );
        const privatePath = "/private/workspace/lock";
        backend[step].mockRejectedValueOnce(new Error(prefix + privatePath));

        expect(await recorder.recoverWorkspace(input)).toEqual({
          kind: "skipped",
          reason: "native_error",
          code,
        });
        expect(warn.mock.calls.flat().join("\n")).not.toContain(privatePath);
      },
    );

    it("skips recovery while quiescing", async () => {
      const { backend, recorder } = recoveryFixture();
      await recorder.quiesce();
      expect(await recorder.recoverWorkspace(input)).toEqual({
        kind: "skipped",
        reason: "quiescing",
      });
      for (const method of Object.values(backend))
        expect(method).not.toHaveBeenCalled();
    });

    it("drains recovery before interrupting for a switch", async () => {
      const { backend, recorder } = recoveryFixture();
      expect(await recorder.start(turn)).toEqual({
        kind: "recorded",
        runId: "run-1",
      });
      const pending = defer();
      backend.agentRunListFinalizing.mockImplementationOnce(async () => {
        await pending.promise;
        return JSON.stringify(finalizing);
      });

      const recovery = recorder.recoverWorkspace(input);
      const switching = recorder.beginSwitch("workspace_switched");
      await new Promise<void>((resolve) => setImmediate(resolve));
      const interruptsWhileListing =
        backend.agentRunInterrupt.mock.calls.length;
      pending.release();
      const result = await recovery;
      await (await switching).resume(false);

      expect(interruptsWhileListing).toBe(0);
      expect(result).toEqual({ kind: "skipped", reason: "quiescing" });
      expect(backend.agentRunListFinalizing).toHaveBeenCalledBefore(
        backend.agentRunInterrupt,
      );
      expect(backend.agentRunInterrupt).toHaveBeenCalledTimes(1);
      expect(backend.agentRunGetStatus).not.toHaveBeenCalled();
      expect(backend.agentRunRecover).not.toHaveBeenCalled();
    });

    it.each([
      ["the flag closes", false, "not_recording"],
      [
        "forgetAll replaces the workspace and the flag closes",
        true,
        "workspace_changed",
      ],
    ] as const)("stops recovery when %s", async (_, forget, reason) => {
      const { backend, recorder, disable } = recoveryFixture();
      const pending = defer();
      backend.agentRunListFinalizing.mockImplementationOnce(async () => {
        await pending.promise;
        return JSON.stringify(finalizing);
      });

      const recovery = recorder.recoverWorkspace(input);
      if (forget) recorder.forgetAll();
      disable();
      pending.release();

      expect(await recovery).toEqual({ kind: "skipped", reason });
      expect(backend.agentRunListFinalizing).toHaveBeenCalledTimes(1);
      expect(backend.agentRunGetStatus).not.toHaveBeenCalled();
      expect(backend.agentRunRecover).not.toHaveBeenCalled();
    });

    it("keeps live Runs and admits a start while recovery is pending", async () => {
      const { backend, recorder, rows } = recoveryFixture();
      const active = {
        ...turn,
        route: "mastra" as const,
        mastraMemoryTurn: true,
      };
      const next = {
        ...active,
        operationId: "next",
        chatSessionId: "next-chat",
      };
      expect(await recorder.start(active)).toEqual({
        kind: "recorded",
        runId: "run-1",
      });
      const previousRow = { ...rows.get("run-1") };
      const entered = defer();
      const pending = defer();
      backend.agentRunRecover.mockImplementationOnce(async () => {
        entered.release();
        await pending.promise;
        return "[]";
      });

      const recovery = recorder.recoverWorkspace(input);
      await Promise.race([entered.promise, recovery]);
      const started = recorder.start(next);
      try {
        expect(
          await Promise.race([
            started,
            new Promise<void>((resolve) => setImmediate(resolve)),
          ]),
        ).toEqual({ kind: "recorded", runId: "run-2" });
      } finally {
        pending.release();
      }

      expect(await recovery).toEqual({
        kind: "done",
        results: [],
        ownLeftovers: [],
        ownerFailures: 0,
      });
      expect(recorder.resolveMastraMemoryRun(active)).toBe("run-1");
      expect(recorder.resolveMastraMemoryRun(next)).toBe("run-2");
      expect(rows.get("run-1")).toEqual(previousRow);
      expect(backend.agentRunInterrupt).not.toHaveBeenCalled();
      expect(backend.agentRunRecoverFinalizing).not.toHaveBeenCalled();
    });
  });

  describe("own workspace recovery", () => {
    const input = { minActivityAgeSecs: 30 };
    const complete = {
      userMessageComplete: true,
      assistantMessageComplete: true,
    };

    function owned(runId: string, status: AgentRunState["status"] = "running") {
      return {
        runId,
        projectId: turn.projectId,
        chatSessionId: `${runId}-chat`,
        turnId: `${runId}-turn`,
        status,
        version: 4,
        interruptReason: status === "interrupted" ? "renderer_lost" : null,
        finalizingTargetStatus: status === "finalizing" ? "completed" : null,
        originUserMessageId: `${runId}-user`,
        originAssistantMessageId: `${runId}-assistant` as string | null,
        activityAt: "2026-12-02 00:00:00",
      };
    }

    function listOwned(
      { backend, rows }: ReturnType<typeof fixture>,
      ...listed: ReturnType<typeof owned>[]
    ) {
      for (const {
        runId,
        projectId,
        chatSessionId,
        status,
        version,
      } of listed) {
        if (!rows.has(runId))
          rows.set(runId, {
            runId,
            projectId,
            chatSessionId,
            status,
            version,
            ownedByCaller: true,
          });
      }
      backend.agentRunListOwned.mockResolvedValue(JSON.stringify(listed));
    }

    it("does not list owned Runs with the flag closed", async () => {
      const { backend, recorder, disable } = fixture();
      disable();
      expect(await recorder.recoverWorkspace(input)).toEqual({
        kind: "skipped",
        reason: "not_recording",
      });
      expect(backend.agentRunListOwned).not.toHaveBeenCalled();
    });

    it("interrupts owned leftovers in all active statuses after foreign recovery", async () => {
      const setup = fixture();
      const { backend, recorder } = setup;
      const active = (
        ["running", "waiting_user", "waiting_approval"] as const
      ).map((status) => owned(status, status));
      listOwned(setup, ...active);
      backend.agentRunRecover.mockResolvedValueOnce(
        JSON.stringify([
          {
            outcome: "recovered",
            results: [{ runId: "foreign", version: 2, outcome: "interrupted" }],
          },
        ]),
      );

      const result = await recorder.recoverWorkspace(input);

      expect(backend.agentRunListOwned).toHaveBeenCalledExactlyOnceWith({});
      expect(backend.agentRunRecover).toHaveBeenCalledBefore(
        backend.agentRunListOwned,
      );
      expect(backend.agentRunInterrupt.mock.calls).toEqual(
        active.map(({ runId, status, version }) => [
          {
            runId,
            expectedStatus: status,
            version,
            reason: "workspace_switched",
          },
        ]),
      );
      expect(result).toEqual({
        kind: "done",
        results: [{ runId: "foreign", outcome: "interrupted" }],
        ownerFailures: 0,
        ownLeftovers: active.map(({ runId }) => ({
          runId,
          outcome: "interrupted",
        })),
      });
    });

    it("leaves interrupted owned Runs untouched", async () => {
      const setup = fixture();
      const { backend, recorder } = setup;
      listOwned(setup, owned("paused", "interrupted"), owned("leftover"));

      await recorder.recoverWorkspace(input);

      expect(backend.agentRunInterrupt.mock.calls).toEqual([
        [expect.objectContaining({ runId: "leftover" })],
      ]);
      expect(backend.agentRunRecoverFinalizing).not.toHaveBeenCalled();
    });

    it("skips a resuming Run through claim cleanup and recovers it afterward", async () => {
      const setup = fixture();
      const { backend, recorder, rows } = setup;
      const run = owned("resuming");
      const other = owned("leftover");
      listOwned(setup, run, other);
      const port = recorder.openInterruptedRun();
      const cleaning = defer();
      const releaseCleanup = defer();
      backend.agentRunGetStatus.mockImplementationOnce(async () => {
        cleaning.release();
        await releaseCleanup.promise;
        return JSON.stringify(rows.get(run.runId));
      });
      const work = port.enqueueResume(run.runId, async () => {
        try {
          throw new Error("resume failed");
        } finally {
          // A newer version leaves the Run for recovery to interrupt.
          await port.interruptClaim(
            {
              runId: run.runId,
              projectId: run.projectId,
              chatSessionId: run.chatSessionId,
              operationId: run.turnId,
              requestId: "resume-request",
              expectedVersion: run.version - 2,
              senderId: turn.senderId,
            },
            () => true,
          );
        }
      });
      const rejected = expect(work).rejects.toThrow("resume failed");
      await cleaning.promise;
      try {
        await expect(recorder.recoverWorkspace(input)).resolves.toMatchObject({
          kind: "done",
          ownLeftovers: [{ runId: other.runId, outcome: "interrupted" }],
        });
      } finally {
        releaseCleanup.release();
        await rejected;
      }

      listOwned(setup, run);
      await expect(recorder.recoverWorkspace(input)).resolves.toMatchObject({
        kind: "done",
        ownLeftovers: [{ runId: run.runId, outcome: "interrupted" }],
      });
      expect(rows.get(run.runId)?.status).toBe("interrupted");
    });

    it("leaves an owned Run with a tracked runId untouched", async () => {
      const setup = fixture();
      const { backend, recorder } = setup;
      await recorder.start(turn);
      // Use a different turn to exercise the runId check independently.
      listOwned(
        setup,
        { ...owned("run-1"), chatSessionId: turn.chatSessionId, version: 0 },
        owned("leftover"),
      );

      await recorder.recoverWorkspace(input);

      expect(backend.agentRunInterrupt.mock.calls).toEqual([
        [expect.objectContaining({ runId: "leftover" })],
      ]);
    });

    it("leaves a Native insert with a matching pending start untouched", async () => {
      const setup = fixture();
      const { backend, recorder } = setup;
      const inserted = defer();
      const pending = defer();
      const insert = backend.agentRunStart.getMockImplementation()!;
      backend.agentRunStart.mockImplementationOnce(async (payload) => {
        const result = await insert(payload);
        inserted.release();
        await pending.promise;
        return result;
      });

      const start = recorder.start(turn);
      try {
        await Promise.race([inserted.promise, start]);
        listOwned(
          setup,
          {
            ...owned("run-1"),
            chatSessionId: turn.chatSessionId,
            turnId: turn.operationId,
            version: 0,
            originUserMessageId: turn.userMessageId,
            originAssistantMessageId: turn.assistantMessageId,
          },
          { ...owned("leftover"), turnId: turn.operationId },
        );
        await recorder.recoverWorkspace(input);

        expect(backend.agentRunInterrupt.mock.calls).toEqual([
          [expect.objectContaining({ runId: "leftover" })],
        ]);
      } finally {
        pending.release();
        expect(await start).toEqual({ kind: "recorded", runId: "run-1" });
      }
    });

    it("passes stored message identities and evidence for owned finalizing Runs", async () => {
      const read = vi.fn(async () => complete);
      const setup = fixture(read);
      const { backend, recorder } = setup;
      const run = owned("finishing", "finalizing");
      listOwned(setup, run);

      const result = await recorder.recoverWorkspace(input);

      expect(read).toHaveBeenCalledExactlyOnceWith({
        projectId: run.projectId,
        chatSessionId: run.chatSessionId,
        userMessageId: run.originUserMessageId,
        assistantMessageId: run.originAssistantMessageId,
      });
      expect(backend.agentRunRecoverFinalizing).toHaveBeenCalledExactlyOnceWith(
        {
          runId: run.runId,
          version: run.version,
          reason: "workspace_switched",
          ...complete,
        },
      );
      expect(result).toMatchObject({
        kind: "done",
        ownLeftovers: [{ runId: run.runId, outcome: "finalized" }],
      });
    });

    it.each([
      ["no reader", undefined],
      [
        "a reader exception",
        () => Promise.reject(new Error("private reader text")),
      ],
      [
        "non-boolean evidence",
        () =>
          Promise.resolve({ ...complete, assistantMessageComplete: "false" }),
      ],
      [
        "a missing boolean",
        () => Promise.resolve({ assistantMessageComplete: true }),
      ],
      ["null evidence", () => Promise.resolve(null)],
      ["no assistant ID", () => Promise.resolve(complete)],
    ] as const)(
      "leaves owned finalizing Runs untouched with %s",
      async (problem, read) => {
        const reader =
          read &&
          vi
            .fn<NonNullable<Parameters<typeof fixture>[0]>>()
            .mockImplementation(
              read as NonNullable<Parameters<typeof fixture>[0]>,
            );
        const setup = fixture(reader);
        const { backend, recorder, rows } = setup;
        const run = owned("finishing", "finalizing");
        if (problem === "no assistant ID") run.originAssistantMessageId = null;
        listOwned(setup, run, owned("leftover"));

        await recorder.recoverWorkspace(input);

        expect(backend.agentRunInterrupt.mock.calls).toEqual([
          [expect.objectContaining({ runId: "leftover" })],
        ]);
        expect(backend.agentRunRecoverFinalizing).not.toHaveBeenCalled();
        expect(rows.get(run.runId)?.status).toBe("finalizing");
        if (reader)
          expect(reader).toHaveBeenCalledTimes(
            problem === "no assistant ID" ? 0 : 1,
          );
      },
    );

    it.each([
      ["agentRunInterrupt", "running"],
      ["agentRunRecoverFinalizing", "finalizing"],
    ] as const)(
      "continues after an owned row error in %s without logging private data",
      async (method, status) => {
        const setup = fixture(async () => complete);
        const { backend, recorder, warn } = setup;
        const privateRun = "private-run";
        listOwned(setup, owned(privateRun, status), owned("leftover"));
        backend[method].mockRejectedValueOnce(
          new Error(
            `AGENT_RUN_VERSION_OR_STATUS_MISMATCH private Native text /private/workspace ${privateRun}`,
          ),
        );

        expect(await recorder.recoverWorkspace(input)).toEqual({
          kind: "done",
          results: [],
          ownerFailures: 0,
          ownLeftovers: [{ runId: "leftover", outcome: "interrupted" }],
        });
        expect(backend[method]).toHaveBeenCalledWith(
          expect.objectContaining({ runId: privateRun }),
        );
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
        );
        const log = warn.mock.calls.flat().join("\n");
        for (const privateText of [
          "private Native text",
          "/private/workspace",
          privateRun,
        ])
          expect(log).not.toContain(privateText);
      },
    );

    describe.each(["not_recording", "quiescing", "workspace_changed"] as const)(
      "owned recovery stops with %s",
      (reason) => {
        it.each([
          ["agentRunRecover", 0, 0, 0, 0],
          ["agentRunListOwned", 1, 0, 0, 0],
          ["readTurnPersistence", 1, 1, 0, 0],
          ["agentRunRecoverFinalizing", 1, 1, 1, 0],
          ["agentRunInterrupt", 1, 1, 1, 1],
        ] as const)(
          "after awaiting %s",
          async (step, lists, reads, finalizes, interrupts) => {
            const entered = defer();
            const pending = defer();
            async function pause() {
              entered.release();
              await pending.promise;
            }
            const read = vi.fn(async () => complete);
            const setup = fixture(read);
            const { backend, recorder, disable } = setup;
            listOwned(
              setup,
              owned("finishing", "finalizing"),
              owned("first"),
              owned("next"),
            );
            if (step === "readTurnPersistence") {
              read.mockImplementationOnce(async () => {
                await pause();
                return complete;
              });
            } else {
              const method = backend[step];
              const reply = method.getMockImplementation()!;
              method.mockImplementationOnce(async (payload) => {
                const result = await reply(payload);
                await pause();
                return result;
              });
            }

            const recovery = recorder.recoverWorkspace(input);
            let drain: Promise<void> | undefined;
            try {
              expect(
                await Promise.race([
                  entered.promise.then(() => "entered"),
                  recovery,
                ]),
              ).toBe("entered");
              if (reason === "not_recording") disable();
              else if (reason === "workspace_changed") recorder.forgetAll();
              else {
                drain = recorder.quiesce();
                expect(
                  await Promise.race([
                    drain.then(() => "drained"),
                    new Promise<string>((resolve) =>
                      setImmediate(() => resolve("pending")),
                    ),
                  ]),
                ).toBe("pending");
              }
            } finally {
              pending.release();
            }

            expect(await recovery).toEqual({ kind: "skipped", reason });
            await drain;
            expect(backend.agentRunListOwned).toHaveBeenCalledTimes(lists);
            expect(read).toHaveBeenCalledTimes(reads);
            expect(backend.agentRunRecoverFinalizing).toHaveBeenCalledTimes(
              finalizes,
            );
            expect(backend.agentRunInterrupt).toHaveBeenCalledTimes(interrupts);
          },
        );
      },
    );
  });

  it("Mastra の起点を段 0 として一度だけ渡し、legacy の応答 checkpoint では上書きしない", async () => {
    const { recorder, backend } = fixture();
    const origin = {
      request: "request",
      activeSceneId: null,
      effectiveSceneId: "scene",
      language: "en" as const,
      limits: { tokenBudget: 500, maxToolCalls: 4, maxUserQuestions: 2 },
    };
    const input = {
      ...turn,
      route: "mastra" as const,
      mastraMemoryTurn: true,
      mastraOrigin: origin,
    };
    expect(await recorder.start(input)).toMatchObject({ kind: "recorded" });
    const checkpoint = { format: "mastra-resume-1", origin };
    expect(backend.agentRunStart).toHaveBeenCalledWith(
      expect.objectContaining({
        initialCheckpoint: {
          checkpoint,
          digest: sha256Hex(canonicalJson(checkpoint)),
        },
      }),
    );
    expect(
      await recorder.start({
        ...input,
        mastraOrigin: { ...origin, request: "other" },
      }),
    ).toMatchObject({ kind: "unrecorded" });
    expect(backend.agentRunStart).toHaveBeenCalledOnce();
    await recorder.recordResponse({
      ...turn,
      executionId: "execution",
      chatMessageId: turn.assistantMessageId,
      model: turn.modelId,
      toolUses: [],
    });
    expect(backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
  });

  it("binds memory only to the admitted live Mastra Run for this sender, turn and conversation", async () => {
    for (const input of [turn, { ...turn, route: "mastra" as const }]) {
      const { recorder } = fixture();
      await recorder.start(input);
      expect(recorder.resolveMastraMemoryRun(turn)).toBeUndefined();
    }
    const { recorder, backend } = fixture();
    expect(await recorder.start({ ...turn, mastraMemoryTurn: true })).toEqual({
      kind: "unrecorded",
      cause: "other",
    });
    expect(backend.agentRunStart).not.toHaveBeenCalled();
    const key = { ...turn, operationId: "admitted" };
    await recorder.start({ ...key, route: "mastra", mastraMemoryTurn: true });
    expect(backend.agentRunStart).toHaveBeenCalledWith(
      expect.objectContaining({ mastraMemoryTurn: true }),
    );
    expect(recorder.resolveMastraMemoryRun(key)).toBe("run-1");
    for (const change of [
      { senderId: 88 },
      { operationId: "other" },
      { projectId: "other" },
      { chatSessionId: "other" },
      { assistantMessageId: "other" },
    ]) {
      expect(
        recorder.resolveMastraMemoryRun({ ...key, ...change }),
      ).toBeUndefined();
    }
    await recorder.interrupt(key, "renderer_lost");
    expect(recorder.resolveMastraMemoryRun(key)).toBeUndefined();
  });

  it("同じ版の中断が確定した後だけ会話を空きとし、開始・再開待ちも駆動中にする", async () => {
    const { recorder } = fixture();
    const port = recorder.openInterruptedRun();
    const driving = (version = 1) =>
      port.isDriving("run-1", turn.chatSessionId, undefined, version);
    const start = recorder.start(turn);
    expect(driving()).toBe(true);
    await start;
    expect(driving()).toBe(true);
    const interrupt = recorder.interrupt(turn, "renderer_lost");
    expect(driving()).toBe(true);
    await interrupt;
    expect(driving()).toBe(false);
    expect(driving(2)).toBe(true);
    expect(port.isDriving("run-1", turn.chatSessionId, turn.operationId)).toBe(
      true,
    );
    const pending = defer();
    const resume = port.enqueueResume("run-1", () => pending.promise);
    expect(driving()).toBe(true);
    pending.release();
    await resume;
    expect(driving()).toBe(false);
  });

  it("withholds the M Run while a state change is pending or its receipt is unknown", async () => {
    const { recorder, backend } = fixture();
    const key = { ...turn, route: "mastra" as const, mastraMemoryTurn: true };
    await recorder.start(key);
    expect(recorder.resolveMastraMemoryRun(key)).toBe("run-1");
    const receipt = defer();
    backend.agentRunInterrupt.mockImplementationOnce(async () => {
      await receipt.promise;
      throw new Error("lost receipt");
    });
    const interrupted = recorder.interrupt(key, "renderer_lost");
    expect(recorder.resolveMastraMemoryRun(key)).toBeUndefined();
    receipt.release();
    await expect(interrupted).rejects.toThrow();
    // Cached status still says running, but the recorder must first refresh it.
    expect(recorder.resolveMastraMemoryRun(key)).toBeUndefined();
    expect(backend.agentRunGetStatus).not.toHaveBeenCalled();
    await recorder.interrupt(key, "renderer_lost");
    expect(backend.agentRunGetStatus).toHaveBeenCalledWith({ runId: "run-1" });
    expect(recorder.resolveMastraMemoryRun(key)).toBeUndefined();
  });

  it("keeps a pending lookup read-only and recognizes only the matching waiting state", async () => {
    const { recorder, backend } = fixture();
    const key = { ...turn, route: "mastra" as const, mastraMemoryTurn: true };
    await recorder.start(key);
    const receipt = defer();
    backend.agentRunGetPendingApproval.mockImplementationOnce(async () => {
      await receipt.promise;
      return "null";
    });
    const read = recorder.getPendingApproval("run-1");
    expect(recorder.resolveMastraMemoryRun(key)).toBe("run-1");
    receipt.release();
    await read;
    const opening = recorder.openApproval({ ...approval, expectedVersion: 0 });
    expect(recorder.resolveMastraMemoryRun(key)).toBeUndefined();
    await opening;
    expect(recorder.resolveMastraMemoryRun(key)).toBeUndefined();
    expect(
      recorder.resolveMastraMemoryRun(key, "waiting_user"),
    ).toBeUndefined();
    expect(recorder.resolveMastraMemoryRun(key, "waiting_approval")).toBe(
      "run-1",
    );
  });

  it.each([
    ["finalizing", "agentRunBeginFinalizing", "finalizing"],
    ["finalized", "agentRunFinishFinalizing", "completed"],
    ["closed terminal", "agentRunFinishWithoutMessages", "cancelled"],
    ["closed interrupt", "agentRunInterrupt", "interrupted"],
  ] as const)(
    "checks the project before %s reaches Native",
    async (event, nativeMethod, status) => {
      for (const project of [{ projectId: turn.projectId }, {}]) {
        const { recorder, backend } = fixture();
        const key = { senderId: turn.senderId, operationId: turn.operationId };
        const begin = (run: typeof key & { projectId?: string }) =>
          recorder.beginFinalizing(run, "completed", turn.assistantMessageId);
        const invoke = {
          finalizing: begin,
          finalized: (run: typeof key) => recorder.finishFinalizing(run),
          "closed terminal": (run: typeof key) =>
            recorder.finishWithoutMessages(run, "user_stop"),
          "closed interrupt": (run: typeof key) =>
            recorder.interrupt(run, "renderer_lost"),
        }[event];
        await recorder.start(turn);
        if (event === "finalized") await begin(key);
        for (const method of Object.values(backend)) method.mockClear();

        const otherProject = { ...key, projectId: "other" };
        await expect(invoke(otherProject)).resolves.toBeUndefined();
        for (const method of Object.values(backend)) {
          expect(method).not.toHaveBeenCalled();
        }
        await expect(invoke({ ...key, ...project })).resolves.toMatchObject({
          runId: "run-1",
          status,
        });
        expect(backend[nativeMethod]).toHaveBeenCalledOnce();
      }
    },
  );

  it("makes no Native call with the flag closed, including through existing handles", async () => {
    const { backend, recorder, recordedRun, disable } = fixture();
    const { transact } = await recordedRun();
    Object.values(backend).forEach((method) => method.mockClear());
    disable();
    const interactionCas = {
      runId: "run-1",
      expectedVersion: 0,
      interactionId: "approval-1",
      interactionVersion: 0,
    };
    const refused = "AGENT_RUN_NOT_RECORDING";
    expect(await recorder.start(turn)).toEqual({ kind: "not_recording" });
    expect(await recorder.recordResponse(response)).toBe("not_recording");
    expect(recorder.resolveRun(resolveInput)).toEqual({
      kind: "not_recording",
    });
    await recorder.recordSubagentExecution(response);
    await recorder.beginFinalizing(turn, "completed", turn.assistantMessageId);
    await recorder.finishFinalizing(turn);
    await recorder.finishWithoutMessages(turn, "user_stop");
    await recorder.interrupt(turn, "renderer_lost");
    await recorder.interruptAll("app_shutdown");
    await recorder.interruptSender(turn.senderId, "renderer_lost");
    expect(await recorder.getPendingApproval("run-1")).toBeNull();
    await expect(
      recorder.openApproval({ ...approval, expectedVersion: 0 }),
    ).rejects.toThrow(refused);
    await expect(
      recorder.decideApproval({ ...interactionCas, decision: "approved" }),
    ).rejects.toThrow(refused);
    await expect(
      recorder.invalidateApproval({ ...interactionCas, outcome: "expired" }),
    ).rejects.toThrow(refused);
    await expect(
      recorder.interruptForApprovalTimeout(interactionCas),
    ).rejects.toThrow(refused);
    await expect(recorder.appendToolCalls("run-1", [])).rejects.toThrow(
      refused,
    );
    await expect(
      recorder.updateToolCall("run-1", approval, {}),
    ).rejects.toThrow(refused);
    const op = vi.fn();
    await expect(transact(op)).rejects.toThrow(refused);
    expect(op).not.toHaveBeenCalled();
    expect(await recorder.interruptForSwitch("workspace_switched")).toEqual([]);
    for (const method of Object.values(backend))
      expect(method).not.toHaveBeenCalled();
  });

  it("Native の開始 1 回で checkpoint を渡し、確定を待って同じ送信元と操作の再通知を共有する", async () => {
    const { backend, recorder } = fixture();
    const entered = defer();
    const release = defer();
    const nativeStart = backend.agentRunStart.getMockImplementation()!;
    backend.agentRunStart.mockImplementationOnce(async (payload) => {
      entered.release();
      await release.promise;
      return nativeStart(payload);
    });
    const settled = vi.fn();
    const first = recorder.start(checkpointTurn).then((result) => {
      settled(result);
      return result;
    });
    await entered.promise;
    const second = recorder.start({
      ...checkpointTurn,
      w0: {
        limits: checkpointTurn.w0.limits,
        turn: checkpointTurn.w0.turn,
        assistantCreatedAt: checkpointTurn.w0.assistantCreatedAt,
        userCreatedAt: checkpointTurn.w0.userCreatedAt,
      },
    });
    expect(settled).not.toHaveBeenCalled();
    release.release();
    const recorded = { kind: "recorded", runId: "run-1" };
    expect(await Promise.all([first, second])).toEqual([recorded, recorded]);
    expect(await recorder.start(checkpointTurn)).toEqual(recorded);
    expect(
      await recorder.start({
        ...checkpointTurn,
        mastraMemoryTurn: false,
        supersede: undefined,
      }),
    ).toEqual(recorded);
    expect(backend.agentRunWriteCheckpoint).not.toHaveBeenCalled();
    expect(backend.agentRunStart).toHaveBeenCalledExactlyOnceWith({
      runId: "run-1",
      projectId: "project",
      chatSessionId: "chat",
      turnId: "turn",
      route: "legacy",
      originUserMessageId: "user",
      originAssistantMessageId: "assistant",
      modelProviderId: "provider",
      modelId: "model",
      endpointHash: "endpoint-hash",
      initialCheckpoint: {
        checkpoint: expect.objectContaining({
          v: 1,
          origin: {
            user: {
              id: "user",
              content: checkpointTurn.userMessage,
              createdAt: checkpointTurn.w0.userCreatedAt,
              mentionedSceneIds: checkpointTurn.w0.turn.mentionedSceneIds,
            },
            assistant: {
              id: "assistant",
              createdAt: checkpointTurn.w0.assistantCreatedAt,
            },
          },
          turn: checkpointTurn.w0.turn,
          limits: checkpointTurn.w0.limits,
        }),
        digest: expect.stringMatching(/^[0-9a-f]{64}$/u),
      },
    });
    expect(
      await recorder.start({
        ...checkpointTurn,
        senderId: 8,
        chatSessionId: "other",
      }),
    ).toEqual({
      kind: "recorded",
      runId: "run-2",
    });
  });

  it("finalizing と finalized で完了した Run の開始を再通知しても記録済みにならない", async () => {
    const { backend, recorder } = fixture();
    expect(await recorder.start(checkpointTurn)).toEqual({
      kind: "recorded",
      runId: "run-1",
    });
    expect(
      await recorder.beginFinalizing(
        checkpointTurn,
        "completed",
        checkpointTurn.assistantMessageId,
      ),
    ).toMatchObject({ status: "finalizing" });
    expect(await recorder.finishFinalizing(checkpointTurn)).toMatchObject({
      status: "completed",
    });

    expect(await recorder.start(checkpointTurn)).toEqual({
      kind: "unrecorded",
      cause: "other",
    });
    expect(backend.agentRunStart).toHaveBeenCalledOnce();
    expect(backend.agentRunFinishFinalizing).toHaveBeenCalledOnce();
    expect(backend.agentRunFinishWithoutMessages).not.toHaveBeenCalled();
  });

  it.each(
    Object.entries({
      route: "legacy",
      mastraMemoryTurn: true,
      mastraMemoryEnabled: true,
      userMessageId: "other-user",
      assistantMessageId: "other-assistant",
      providerId: "other-provider",
      modelId: "other-model",
      endpointHash: "other-endpoint-hash",
      supersede: "other-run",
      projectId: "other-project",
      chatSessionId: "other-chat",
    } as const),
  )("refuses a start replay with a changed %s", async (field, value) => {
    const { backend, recorder } = fixture();
    const input = { ...turn, route: "mastra" } as const;
    const started = { kind: "recorded", runId: "run-1" };
    expect(await recorder.start(input)).toEqual(started);
    expect(await recorder.start({ ...input, [field]: value })).toEqual({
      kind: "unrecorded",
      cause: "other",
    });
    expect(await recorder.start(input)).toEqual(started);
    expect(backend.agentRunStart).toHaveBeenCalledTimes(1);
    expect(backend.agentRunStartSuperseding).not.toHaveBeenCalled();
    expect(await recorder.recordResponse(response)).toBe("recorded");
    expect(recorder.resolveRun(resolveInput)).toMatchObject(started);
  });

  it.each([
    { route: "mastra", mastraMemoryEnabled: true },
    { route: "mastra", mastraMemoryEnabled: false },
    { route: "legacy", mastraMemoryEnabled: false },
  ] as const)(
    "台帳は経路と記憶設定に応じて引数を残し、照合値は常に残す（%j）",
    async ({ route, mastraMemoryEnabled }) => {
      const { backend, recorder } = fixture();
      await recorder.start({
        ...turn,
        route,
        mastraMemoryTurn: route === "mastra",
        mastraMemoryEnabled,
      });
      expect(AGENT_APPROVAL_PROTECTED_TOOL_NAMES).toHaveLength(14);
      const toolUses = [
        ...AGENT_APPROVAL_PROTECTED_TOOL_NAMES,
        "get_scene",
      ].map((name) => ({
        id: name,
        name,
        input: { marker: `private-${name}` },
      }));
      expect(await recorder.recordResponse({ ...response, toolUses })).toBe(
        "recorded",
      );
      const approved = [
        "delete_event",
        "remove_event_relation",
        "apply_ai_tree_plan",
      ];
      expect(backend.agentRunAppendToolCalls.mock.calls[0]![0]).toMatchObject({
        entries: toolUses.map(({ id, name, input }) => ({
          toolCallId: id,
          name,
          canonicalArgs:
            route === "legacy" ||
            (mastraMemoryEnabled && approved.includes(name))
              ? input
              : null,
          argsDigest: sha256Hex(canonicalJson(input)),
        })),
      });
    },
  );

  it.each([
    { name: "get_scene", mastraMemoryEnabled: false },
    { name: "get_scene", mastraMemoryEnabled: true },
    { name: "delete_event", mastraMemoryEnabled: false },
    { name: "delete_event", mastraMemoryEnabled: true },
    { name: "remove_event_relation", mastraMemoryEnabled: true },
    { name: "apply_ai_tree_plan", mastraMemoryEnabled: true },
  ])(
    "Mastra は台帳の上限を超えた引数の全文を省いて記録を続ける（%j）",
    async ({ name, mastraMemoryEnabled }) => {
      const { backend, recorder } = fixture();
      await recorder.start({ ...turn, route: "mastra", mastraMemoryEnabled });
      const input = {
        text: "あ".repeat(AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES),
      };
      expect(
        await recorder.recordResponse({
          ...response,
          toolUses: [{ id: "call", name, input }],
        }),
      ).toBe("recorded");
      expect(backend.agentRunAppendToolCalls.mock.calls[0]![0]).toMatchObject({
        entries: [
          {
            canonicalArgs: null,
            argsDigest: sha256Hex(canonicalJson(input)),
            executionState: "pending",
          },
        ],
      });
      expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
    },
  );

  it.each([
    { first: "作者の発言", retry: "別の発言" },
    { first: "作者の発言", retry: undefined },
    { first: undefined, retry: "作者の発言" },
    { first: "\uD800", retry: "�" },
  ])(
    "本文が違う再通知を拒み、初回の Run を保つ（%#）",
    async ({ first, retry }) => {
      const { backend, recorder } = fixture();
      const input = { ...turn, userMessage: first };
      const recorded = { kind: "recorded", runId: "run-1" };
      expect(await recorder.start(input)).toEqual(recorded);
      expect(await recorder.start({ ...input, userMessage: retry })).toEqual({
        kind: "unrecorded",
        cause: "other",
      });
      expect(await recorder.start(input)).toEqual(recorded);
      expect(backend.agentRunStart).toHaveBeenCalledTimes(1);
      expect(backend.agentRunStart.mock.calls[0]?.[0]).not.toHaveProperty(
        "userMessage",
      );
      expect(backend.agentRunStartSuperseding).not.toHaveBeenCalled();
      expect(await recorder.recordResponse(response)).toBe("recorded");
      expect(recorder.resolveRun(resolveInput)).toMatchObject(recorded);
    },
  );

  const { w0 } = checkpointTurn;
  it.each([
    ["作者本文", { userMessage: "別の本文" }],
    ["作者メッセージ ID", { userMessageId: "other-user" }],
    ["応答メッセージ ID", { assistantMessageId: "other-assistant" }],
    [
      "作者メッセージ日時",
      { w0: { ...w0, userCreatedAt: w0.assistantCreatedAt } },
    ],
    [
      "応答メッセージ日時",
      { w0: { ...w0, assistantCreatedAt: w0.userCreatedAt } },
    ],
    ...Object.entries({
      activeSceneId: null,
      effectiveSceneId: "other",
      mentionedSceneIds: [...w0.turn.mentionedSceneIds].reverse(),
      mentionedCodexIds: [...w0.turn.mentionedCodexIds].reverse(),
      commandInstruction: "別の指示",
    }).map(
      ([field, value]) =>
        [
          field,
          { w0: { ...w0, turn: { ...w0.turn, [field]: value } } },
        ] as const,
    ),
    ...Object.entries(w0.limits).map(
      ([field, value]) =>
        [
          field,
          { w0: { ...w0, limits: { ...w0.limits, [field]: value + 1 } } },
        ] as const,
    ),
  ] as const)(
    "%s が違う再通知を拒み、元の Run をそのまま共有する",
    async (_field, patch) => {
      const { backend, recorder } = fixture();
      const recorded = { kind: "recorded", runId: "run-1" };
      expect(await recorder.start(checkpointTurn)).toEqual(recorded);
      expect(await recorder.start({ ...checkpointTurn, ...patch })).toEqual({
        kind: "unrecorded",
        cause: "other",
      });
      expect(await recorder.start(checkpointTurn)).toEqual(recorded);
      expect(backend.agentRunStart).toHaveBeenCalledOnce();
      expect(backend.agentRunFinishWithoutMessages).not.toHaveBeenCalled();
      expect(await recorder.recordResponse(response)).toBe("recorded");
      expect(recorder.resolveRun(resolveInput)).toMatchObject(recorded);
    },
  );

  it("checkpoint の UTF-8 JSON 上限ちょうどで開始し、1 byte 超過では Native を呼ばない", async () => {
    const sample = fixture();
    const tokenBudget = 1;
    const input = {
      ...checkpointTurn,
      userMessage: "é",
      w0: { ...w0, limits: { ...w0.limits, tokenBudget } },
    };
    expect(await sample.recorder.start(input)).toMatchObject({
      kind: "recorded",
    });
    const payload = sample.backend.agentRunStart.mock.calls[0]?.[0] as {
      initialCheckpoint: { checkpoint: unknown };
    };
    const bytes = Buffer.byteLength(
      JSON.stringify(payload.initialCheckpoint.checkpoint),
      "utf8",
    );
    const userMessage =
      input.userMessage +
      "a".repeat(deriveCheckpointByteCap(tokenBudget) - bytes);
    const boundary = fixture();
    expect(
      await boundary.recorder.start({ ...input, userMessage }),
    ).toMatchObject({ kind: "recorded" });
    expect(boundary.backend.agentRunStart).toHaveBeenCalledOnce();
    const oversized = fixture();
    expect(
      await oversized.recorder.start({
        ...input,
        userMessage: userMessage + "a",
      }),
    ).toEqual({ kind: "unrecorded", cause: "other" });
    for (const method of Object.values(oversized.backend)) {
      expect(method).not.toHaveBeenCalled();
    }
  });

  it.each([
    { route: "mastra", mastraMemoryTurn: true },
    { route: "legacy", supersede: "interrupted-run" },
  ] as const)("w0 付きの未対応の開始経路を拒む（%j）", async (patch) => {
    const { backend, recorder } = fixture();
    expect(await recorder.start({ ...checkpointTurn, ...patch })).toEqual({
      kind: "unrecorded",
      cause: "other",
    });
    for (const method of Object.values(backend)) {
      expect(method).not.toHaveBeenCalled();
    }
  });

  it("Mastra memory の開始は従来の Native payload を使う", async () => {
    const { backend, recorder } = fixture();
    expect(
      await recorder.start({
        ...turn,
        route: "mastra",
        mastraMemoryTurn: true,
      }),
    ).toMatchObject({ kind: "recorded" });
    expect(backend.agentRunStart).toHaveBeenCalledExactlyOnceWith({
      runId: "run-1",
      projectId: turn.projectId,
      chatSessionId: turn.chatSessionId,
      turnId: turn.operationId,
      route: "mastra",
      mastraMemoryTurn: true,
      originUserMessageId: turn.userMessageId,
      originAssistantMessageId: turn.assistantMessageId,
      modelProviderId: turn.providerId,
      modelId: turn.modelId,
      endpointHash: turn.endpointHash,
    });
  });

  it.each([
    ["AGENT_RUN_UNFINISHED_SESSION_EXISTS", "conversation_busy"],
    ["database or disk is full", "write_failed"],
    ["attempt to write a readonly database", "write_failed"],
    ["AGENT_RUN_OWNER_MISMATCH", "other"],
    ["unexpected failure", "other"],
  ])(
    "Native の開始拒否 %s は同時の呼出しと再通知で同じ理由を返す",
    async (message, cause) => {
      const { backend, recorder } = fixture();
      backend.agentRunStart.mockRejectedValueOnce(new Error(message));
      const expected = { kind: "unrecorded", cause };
      expect(
        await Promise.all([recorder.start(turn), recorder.start(turn)]),
      ).toEqual([expected, expected]);
      expect(await recorder.start(turn)).toEqual(expected);
      expect(backend.agentRunStart).toHaveBeenCalledOnce();
    },
  );

  it("refuses a legacy fallback during a pending Mastra start", async () => {
    const { backend, recorder } = fixture();
    const mastra = recorder.start({ ...turn, route: "mastra" });
    const legacy = recorder.start(turn);
    expect(await Promise.all([mastra, legacy])).toEqual([
      { kind: "recorded", runId: "run-1" },
      { kind: "unrecorded", cause: "other" },
    ]);
    expect(backend.agentRunStart).toHaveBeenCalledTimes(1);
  });

  it("supersede は中断した Run の版と従来の payload を使い、古いハンドルを閉じる", async () => {
    const { backend, recorder, recordedRun } = fixture();
    const old = await recordedRun();
    await recorder.interrupt(turn, "renderer_lost");
    const next = {
      ...turn,
      operationId: "replacement",
      supersede: old.runId,
      route: "mastra",
    } as const;
    expect(await recorder.start(next)).toEqual({
      kind: "recorded",
      runId: "run-2",
    });
    expect(backend.agentRunStartSuperseding).toHaveBeenCalledExactlyOnceWith({
      oldRunId: "run-1",
      oldVersion: 1,
      newRun: {
        runId: "run-2",
        projectId: turn.projectId,
        chatSessionId: turn.chatSessionId,
        turnId: "replacement",
        route: "mastra",
        originUserMessageId: turn.userMessageId,
        originAssistantMessageId: turn.assistantMessageId,
        modelProviderId: turn.providerId,
        modelId: turn.modelId,
        endpointHash: turn.endpointHash,
      },
    });
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
    await expect(old.transact(vi.fn())).rejects.toThrow("AGENT_RUN_TERMINAL");
  });

  it("records both digests and binds only successful ledger executions to the sender and project", async () => {
    const { backend, recorder, recordedRun, toolInputDigest } = fixture();
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
    expect(await recorder.recordResponse(response)).toBe("failed");
    const { runId } = await recordedRun();
    expect(runId).toBe("run-1");
    const digest = createHash("sha256")
      .update('{"a":"first","z":[2,false]}')
      .digest("hex");
    expect(backend.agentRunAppendToolCalls).toHaveBeenCalledExactlyOnceWith({
      runId,
      entries: response.toolUses.map(({ id, name, input }) => ({
        toolCallId: id,
        name,
        canonicalArgs: input,
        argsDigest: name === "write" ? "gate-digest" : digest,
        executionId: response.executionId,
        chatMessageId: response.chatMessageId,
        model: "model",
        capabilityState: "not_issued",
        executionState: "pending",
        mainOwnedProvenanceId: "",
      })),
    });
    expect(toolInputDigest.mock.calls.map(([name]) => name)).toEqual([
      "write",
      "read",
    ]);
    expect(
      await recorder.recordResponse({ ...response, projectId: "other" }),
    ).toBe("failed");
    expect(
      recorder.resolveRun({ ...resolveInput, projectId: "other" }),
    ).toEqual({ kind: "unrecorded" });
    expect(recorder.resolveRun({ ...resolveInput, senderId: 9 })).toEqual({
      kind: "unrecorded",
    });
    expect(
      await recorder.recordResponse({
        ...response,
        executionId: "empty",
        toolUses: [],
      }),
    ).toBe("recorded");
    await recorder.recordSubagentExecution({
      ...response,
      executionId: "child",
    });
    expect(backend.agentRunAddAuditExecutionId.mock.calls).toEqual([
      [{ runId, executionId: "empty" }],
      [{ runId, executionId: "child" }],
    ]);
    for (const executionId of ["empty", "child"]) {
      expect(recorder.resolveRun({ ...resolveInput, executionId })).toEqual({
        kind: "unrecorded",
      });
    }
    expect(backend.agentRunAppendToolCalls).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      kind: "with tools",
      toolUses: [...response.toolUses, { ...response.toolUses[0], id: "" }],
    },
    { kind: "without tools", toolUses: [] },
  ])(
    "rejects a mismatched chatMessageId $kind without writes",
    async ({ toolUses }) => {
      const { backend, recorder } = fixture();
      expect(await recorder.start(turn)).toEqual({
        kind: "recorded",
        runId: "run-1",
      });
      expect(
        await recorder.recordResponse({
          ...response,
          chatMessageId: "other-assistant",
          toolUses,
        }),
      ).toBe("failed");
      expect(backend.agentRunAppendToolCalls).not.toHaveBeenCalled();
      expect(backend.agentRunAddAuditExecutionId).not.toHaveBeenCalled();
      expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
      expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });

      expect(await recorder.recordResponse(response)).toBe("recorded");
      expect(recorder.resolveRun(resolveInput)).toMatchObject({
        kind: "recorded",
        runId: "run-1",
      });
    },
  );

  it("preserves a recorded execution after a mismatched chatMessageId in the same Run", async () => {
    const { backend, recorder, recordedRun } = fixture();
    const { runId } = await recordedRun();

    const result = await recorder.recordResponse({
      ...response,
      chatMessageId: "other-assistant",
    });
    expect(recorder.resolveRun(resolveInput)).toMatchObject({
      kind: "recorded",
      runId,
    });
    expect(result).toBe("failed");
    expect(backend.agentRunAppendToolCalls).toHaveBeenCalledTimes(1);
    expect(backend.agentRunAddAuditExecutionId).not.toHaveBeenCalled();
    expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();

    const nextTool = { ...response.toolUses[0], id: "write-2" };
    expect(
      await recorder.recordResponse({ ...response, toolUses: [nextTool] }),
    ).toBe("recorded");
    expect(backend.agentRunAppendToolCalls).toHaveBeenNthCalledWith(2, {
      runId,
      entries: [
        expect.objectContaining({
          executionId: response.executionId,
          toolCallId: nextTool.id,
        }),
      ],
    });
  });

  it("preserves a recorded execution after a mismatched chatMessageId in another Run", async () => {
    const { recorder, recordedRun } = fixture();
    const { runId } = await recordedRun();
    const other = {
      ...turn,
      operationId: "other",
      chatSessionId: "other",
      assistantMessageId: "other-assistant",
    };
    expect(await recorder.start(other)).toEqual({
      kind: "recorded",
      runId: "run-2",
    });

    const result = await recorder.recordResponse({ ...response, ...other });
    expect(recorder.resolveRun(resolveInput)).toMatchObject({
      kind: "recorded",
      runId,
    });
    expect(result).toBe("failed");
  });

  it("Mastra の読みの ID が空なら同じ応答の書込みを記録済みにしない", async () => {
    const { backend, recorder } = fixture();
    await recorder.start({ ...turn, route: "mastra" });
    expect(
      await recorder.recordResponse({
        ...response,
        toolUses: [
          { id: "", name: "get_scene", input: {} },
          { id: "write", name: "delete_event", input: { eventId: "id" } },
        ],
      }),
    ).toBe("marked_not_resumable");
    expect(backend.agentRunAppendToolCalls).not.toHaveBeenCalled();
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
  });

  describe.each(["legacy", "mastra"] as const)(
    "引数を読めない呼び出しがある応答（%s）",
    (route) => {
      const unreadable = {
        id: "bad",
        name: "read",
        input: {},
        inputUnreadable: true,
      };
      const readable = response.toolUses[0]!;
      const mixed = { ...response, toolUses: [unreadable, readable] };
      const unmarked = new Error("the mark was not written");

      async function started() {
        const f = fixture();
        await f.recorder.start(
          route === "legacy" ? checkpointTurn : { ...turn, route },
        );
        const calls: string[] = [];
        for (const name of [
          "agentRunMarkNotResumable",
          "agentRunAppendToolCalls",
          "agentRunAddAuditExecutionId",
          "agentRunWriteCheckpoint",
        ] as const) {
          const work = f.backend[name].getMockImplementation()!;
          f.backend[name].mockImplementation(async (payload) => {
            calls.push(name);
            return work(payload);
          });
        }
        const ledger = () =>
          f.backend.agentRunAppendToolCalls.mock.calls.flatMap(([payload]) =>
            (payload as { entries: AgentRunLedgerEntry[] }).entries.map(
              ({ toolCallId }) => toolCallId,
            ),
          );
        return { ...f, calls, ledger };
      }
      const checkpoint = route === "legacy" ? ["agentRunWriteCheckpoint"] : [];

      it("再開できない印を先に 1 回だけ書き、読める分を記録する", async () => {
        const { backend, recorder, calls, ledger } = await started();
        expect(await recorder.recordResponse(mixed)).toBe("recorded");
        expect(calls).toEqual([
          "agentRunMarkNotResumable",
          "agentRunAppendToolCalls",
          ...checkpoint,
        ]);
        expect(backend.agentRunMarkNotResumable).toHaveBeenCalledWith({
          runId: "run-1",
          expectedStatus: "running",
          reason: "ledger_write_failed",
        });
        expect(ledger()).toEqual([readable.id]);
        expect(recorder.resolveRun(resolveInput)).toMatchObject({
          kind: "recorded",
        });
      });

      it("全部を読めない時は、印の後に監査の ID だけを足す", async () => {
        const { recorder, calls } = await started();
        expect(
          await recorder.recordResponse({
            ...response,
            toolUses: [unreadable],
          }),
        ).toBe("recorded");
        expect(calls).toEqual([
          "agentRunMarkNotResumable",
          "agentRunAddAuditExecutionId",
          ...checkpoint,
        ]);
      });

      it("印を書けなければ、追記も控えもしない", async () => {
        const { backend, recorder, calls } = await started();
        backend.agentRunMarkNotResumable.mockRejectedValueOnce(unmarked);
        expect(await recorder.recordResponse(mixed)).toBe("failed");
        expect(calls).toEqual([]);
        expect(recorder.resolveRun(resolveInput)).toEqual({
          kind: "unrecorded",
        });
      });

      it("印の後の追記に失敗したら、記録済みにせず、印を重ねない", async () => {
        const { backend, recorder } = await started();
        backend.agentRunAppendToolCalls.mockRejectedValueOnce(
          new Error("append failed"),
        );
        expect(await recorder.recordResponse(mixed)).toBe(
          "marked_not_resumable",
        );
        expect(backend.agentRunMarkNotResumable).toHaveBeenCalledOnce();
        expect(recorder.resolveRun(resolveInput)).toEqual({
          kind: "unrecorded",
        });
      });

      it("全部を読めない応答の監査の ID を足せない時も、記録済みにしない", async () => {
        const { backend, recorder } = await started();
        backend.agentRunAddAuditExecutionId.mockRejectedValueOnce(
          new Error("audit failed"),
        );
        expect(
          await recorder.recordResponse({
            ...response,
            toolUses: [unreadable],
          }),
        ).toBe("marked_not_resumable");
        expect(backend.agentRunMarkNotResumable).toHaveBeenCalledOnce();
      });

      it("動いていない回には、印も追記も書かない", async () => {
        const { recorder, calls } = await started();
        await recorder.interruptSender(turn.senderId, "renderer_lost");
        expect(await recorder.recordResponse(mixed)).toBe("failed");
        expect(calls).toEqual([]);
      });

      it("ID が不正な呼び出しも混ざる時は、ID が不正な時の扱いにする", async () => {
        const { recorder, calls, ledger } = await started();
        expect(
          await recorder.recordResponse({
            ...mixed,
            toolUses: [...mixed.toolUses, { ...readable, id: "" }],
          }),
        ).toBe(route === "legacy" ? "recorded" : "marked_not_resumable");
        expect(calls).toEqual([
          ...(route === "legacy" ? ["agentRunAppendToolCalls"] : []),
          "agentRunMarkNotResumable",
          ...checkpoint,
        ]);
        expect(ledger()).toEqual(route === "legacy" ? [readable.id] : []);
      });
    },
  );

  it("adds only the audit execution ID when all tool call IDs are blank", async () => {
    const { backend, recorder } = fixture();
    await recorder.start(turn);
    expect(
      await recorder.recordResponse({
        ...response,
        toolUses: ["", " \t"].map((id) => ({ ...response.toolUses[0], id })),
      }),
    ).toBe("recorded");
    expect(backend.agentRunAppendToolCalls).not.toHaveBeenCalled();
    expect(backend.agentRunAddAuditExecutionId).toHaveBeenCalledExactlyOnceWith(
      {
        runId: "run-1",
        executionId: response.executionId,
      },
    );
    expect(backend.agentRunMarkNotResumable).toHaveBeenCalledExactlyOnceWith({
      runId: "run-1",
      expectedStatus: "running",
      reason: "ledger_write_failed",
    });
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
  });

  it.each(["interrupted", "finalizing"] as const)(
    "skips ledger writes for a response received while %s",
    async (status) => {
      const { backend, recorder } = fixture();
      await recorder.start(turn);
      if (status === "interrupted") {
        await recorder.interruptSender(turn.senderId, "renderer_lost");
      } else {
        await recorder.beginFinalizing(
          turn,
          "user_stop",
          turn.assistantMessageId,
        );
      }
      expect(await recorder.recordResponse(response)).toBe("failed");
      expect(backend.agentRunAppendToolCalls).not.toHaveBeenCalled();
      expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
    },
  );

  it("rejects a repeated tool call in the same execution", async () => {
    const { recorder, recordedRun, warn } = fixture();
    const { runId } = await recordedRun();

    expect(await recorder.recordResponse(response)).toBe(
      "marked_not_resumable",
    );
    expect(warn).toHaveBeenCalledWith(
      `${runId} AGENT_RUN_DUPLICATE_TOOL_CALL_ID`,
    );
  });

  it("skips the resumability mark when Native rejects an append after interruption", async () => {
    const { backend, recorder, rows } = fixture();
    await recorder.start(turn);
    const nativeAppend =
      backend.agentRunAppendToolCalls.getMockImplementation()!;
    backend.agentRunAppendToolCalls.mockImplementationOnce(async (payload) => {
      rows.set("run-1", {
        ...rows.get("run-1")!,
        version: 1,
        status: "interrupted",
      });
      return nativeAppend(payload);
    });
    expect(await recorder.recordResponse(response)).toBe("failed");
    expect(backend.agentRunAppendToolCalls).toHaveBeenCalledTimes(1);
    expect(backend.agentRunGetStatus).toHaveBeenCalledExactlyOnceWith({
      runId: "run-1",
    });
    expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
  });

  it("keeps audit writes for blank IDs and tool-free responses after interruption", async () => {
    const { backend, recorder } = fixture();
    await recorder.start(turn);
    await recorder.interruptSender(turn.senderId, "renderer_lost");
    expect(
      await recorder.recordResponse({
        ...response,
        toolUses: [{ ...response.toolUses[0], id: "" }],
      }),
    ).toBe("failed");
    expect(
      await recorder.recordResponse({
        ...response,
        executionId: "tool-free",
        toolUses: [],
      }),
    ).toBe("recorded");
    expect(backend.agentRunAddAuditExecutionId.mock.calls).toEqual([
      [{ runId: "run-1", executionId: response.executionId }],
      [{ runId: "run-1", executionId: "tool-free" }],
    ]);
    expect(backend.agentRunAppendToolCalls).not.toHaveBeenCalled();
    expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
  });

  it.each(["first response", "reused execution ID"])(
    "hides the ledger binding when the non-resumable mark fails on %s",
    async (scenario) => {
      const { backend, recorder, recordedRun } = fixture();
      const previous =
        scenario === "reused execution ID" ? await recordedRun() : undefined;
      if (!previous) await recorder.start(turn);
      const markEntered = defer();
      const markRelease = defer();
      backend.agentRunMarkNotResumable.mockImplementationOnce(async () => {
        markEntered.release();
        await markRelease.promise;
        throw new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH");
      });
      const recording = recorder.recordResponse({
        ...response,
        toolUses: ["", "new-call"].map((id) => ({
          ...response.toolUses[0],
          id,
        })),
      });
      await markEntered.promise;
      const duringMark = recorder.resolveRun(resolveInput);
      markRelease.release();
      expect(await recording).toBe("failed");
      expect(backend.agentRunAppendToolCalls).toHaveBeenCalledTimes(
        previous ? 2 : 1,
      );
      expect(duringMark).toEqual({ kind: "unrecorded" });
      expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
      if (previous) {
        const op = vi.fn();
        await expect(previous.transact(op)).rejects.toThrow(
          "AGENT_RUN_NOT_FOUND",
        );
        expect(op).not.toHaveBeenCalled();
      }
    },
  );

  it("refreshes status after ledger failure, reports fallback failure and logs only IDs and markers", async () => {
    const { backend, recorder, rows, warn } = fixture();
    await recorder.start(turn);
    const error = new Error(
      "private body AGENT_RUN_DUPLICATE_TOOL_CALL_ID private request",
    );
    backend.agentRunAppendToolCalls.mockImplementationOnce(async () => {
      rows.set("run-1", {
        ...rows.get("run-1")!,
        version: 1,
        status: "waiting_user",
      });
      throw error;
    });
    expect(await recorder.recordResponse(response)).toBe(
      "marked_not_resumable",
    );
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
    expect(backend.agentRunGetStatus).toHaveBeenCalledExactlyOnceWith({
      runId: "run-1",
    });
    expect(backend.agentRunMarkNotResumable).toHaveBeenCalledExactlyOnceWith({
      runId: "run-1",
      expectedStatus: "waiting_user",
      reason: "ledger_write_failed",
    });
    backend.agentRunAppendToolCalls.mockRejectedValueOnce(error);
    backend.agentRunMarkNotResumable.mockRejectedValueOnce(
      new Error("private payload without marker"),
    );
    expect(await recorder.recordResponse(response)).toBe("failed");
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
    expect(warn.mock.calls).toEqual([
      ["run-1 AGENT_RUN_DUPLICATE_TOOL_CALL_ID"],
      ["run-1 AGENT_RUN_DUPLICATE_TOOL_CALL_ID"],
      ["run-1 AGENT_RUN_RECORDER_FAILED"],
    ]);
  });

  it.each(["valid-looking\n", "a".repeat(65)])(
    "redacts invalid Run IDs in Native error logs",
    async (runId) => {
      const { backend, recorder, warn } = fixture();
      await expect(recorder.getPendingApproval(runId)).rejects.toThrow(
        "AGENT_RUN_NOT_FOUND",
      );
      expect(backend.agentRunGetPendingApproval).toHaveBeenCalledWith({
        runId,
      });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "invalid_id AGENT_RUN_NOT_FOUND",
      );
    },
  );

  it("rejects a colliding execution before Native and revokes an issued handle", async () => {
    const { backend, recorder, recordedRun } = fixture();
    const { transact } = await recordedRun();
    const other = { ...turn, operationId: "other", chatSessionId: "other" };
    await recorder.start(other);
    expect(await recorder.recordResponse({ ...response, ...other })).toBe(
      "marked_not_resumable",
    );
    expect(backend.agentRunMarkNotResumable).toHaveBeenCalledExactlyOnceWith({
      runId: "run-2",
      expectedStatus: "running",
      reason: "ledger_write_failed",
    });
    expect(backend.agentRunAppendToolCalls).toHaveBeenCalledTimes(1);
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
    const op = vi.fn();
    await expect(transact(op)).rejects.toThrow("AGENT_RUN_NOT_FOUND");
    expect(op).not.toHaveBeenCalled();

    expect(await recorder.recordResponse(response)).toBe(
      "marked_not_resumable",
    );
    expect(backend.agentRunAppendToolCalls).toHaveBeenCalledTimes(1);
    expect(backend.agentRunMarkNotResumable).toHaveBeenNthCalledWith(2, {
      runId: "run-1",
      expectedStatus: "running",
      reason: "ledger_write_failed",
    });
  });

  it("revokes the live Run handle when an interrupted Run submits a colliding execution", async () => {
    const { backend, recorder, recordedRun } = fixture();
    const { transact } = await recordedRun();
    const other = { ...turn, senderId: 8, chatSessionId: "other" };
    await recorder.start(other);
    await recorder.interruptSender(other.senderId, "renderer_lost");
    expect(await recorder.recordResponse({ ...response, ...other })).toBe(
      "failed",
    );
    expect(backend.agentRunAppendToolCalls).toHaveBeenCalledTimes(1);
    expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
    const op = vi.fn();
    await expect(transact(op)).rejects.toThrow("AGENT_RUN_NOT_FOUND");
    expect(op).not.toHaveBeenCalled();
  });

  it("marks both Runs when an execution collides during status refresh", async () => {
    const { backend, recorder } = fixture();
    const other = { ...turn, operationId: "other", chatSessionId: "other" };
    await recorder.start(turn);
    await recorder.start(other);
    backend.agentRunInterrupt.mockRejectedValueOnce(
      new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH"),
    );
    await expect(recorder.interrupt(turn, "renderer_lost")).rejects.toThrow(
      "AGENT_RUN_VERSION_OR_STATUS_MISMATCH",
    );
    const entered = defer();
    const release = defer();
    const nativeStatus = backend.agentRunGetStatus.getMockImplementation()!;
    backend.agentRunGetStatus.mockImplementationOnce(async (payload) => {
      entered.release();
      await release.promise;
      return nativeStatus(payload);
    });
    const first = recorder.recordResponse(response);
    await entered.promise;
    const second = await recorder.recordResponse({ ...response, ...other });
    release.release();
    expect(await first).toBe("marked_not_resumable");
    expect(second).toBe("marked_not_resumable");
    expect(backend.agentRunAppendToolCalls).not.toHaveBeenCalled();
    expect(backend.agentRunMarkNotResumable.mock.calls).toEqual(
      ["run-2", "run-1"].map((runId) => [
        { runId, expectedStatus: "running", reason: "ledger_write_failed" },
      ]),
    );
  });

  it.each(["valid IDs", "mixed IDs"])(
    "reserves an execution while its first append is in Native with %s",
    async (ids) => {
      const { backend, recorder } = fixture();
      const other = { ...turn, operationId: "other", chatSessionId: "other" };
      await recorder.start(turn);
      await recorder.start(other);
      const entered = defer();
      const release = defer();
      const nativeAppend =
        backend.agentRunAppendToolCalls.getMockImplementation()!;
      backend.agentRunAppendToolCalls.mockImplementationOnce(
        async (payload) => {
          entered.release();
          await release.promise;
          return nativeAppend(payload);
        },
      );
      const first = recorder.recordResponse({
        ...response,
        toolUses:
          ids === "valid IDs"
            ? response.toolUses
            : [...response.toolUses, { ...response.toolUses[0], id: "" }],
      });
      await entered.promise;
      expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
      const second = await recorder.recordResponse({ ...response, ...other });
      release.release();
      expect(second).toBe("marked_not_resumable");
      expect(await first).toBe("failed");
      expect(backend.agentRunAppendToolCalls).toHaveBeenCalledTimes(1);
      expect(backend.agentRunMarkNotResumable).toHaveBeenCalledExactlyOnceWith({
        runId: "run-2",
        expectedStatus: "running",
        reason: "ledger_write_failed",
      });
      expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
    },
  );

  it("rejects cross-Run port calls inside a transaction before Native", async () => {
    const { backend, recorder, recordedRun } = fixture();
    const { transact } = await recordedRun();
    await recorder.start({
      ...turn,
      operationId: "other",
      chatSessionId: "other",
    });
    await expect(
      transact((expectedVersion) =>
        recorder.openApproval({ ...approval, runId: "run-2", expectedVersion }),
      ),
    ).rejects.toThrow("AGENT_RUN_NOT_FOUND");
    await expect(
      transact(async () => {
        await recorder.getPendingApproval("run-2");
        throw new Error("cross-Run read was allowed");
      }),
    ).rejects.toThrow("AGENT_RUN_NOT_FOUND");
    expect(backend.agentRunOpenApproval).not.toHaveBeenCalled();
    expect(backend.agentRunGetPendingApproval).not.toHaveBeenCalled();
  });

  it.each(["immediate", "after resolution"])(
    "rejects a second port call %s without reaching Native",
    async (timing) => {
      const { backend, recorder, recordedRun } = fixture();
      const { runId, transact } = await recordedRun();
      const followUp = vi.fn(() => recorder.getPendingApproval(runId));
      const refusals: unknown[] = [];

      const opened = await transact((expectedVersion) => {
        const result = recorder.openApproval({ ...approval, expectedVersion });
        const second =
          timing === "immediate" ? followUp() : result.then(followUp);
        void second.catch((error: unknown) => refusals.push(error));
        return result;
      });
      expect(opened.status).toBe("waiting_approval");
      expect(followUp).toHaveBeenCalledOnce();
      expect(backend.agentRunGetPendingApproval).not.toHaveBeenCalled();
      expect(refusals).toEqual([new Error("AGENT_RUN_REENTRANT_TRANSACTION")]);
    },
  );

  it("rejects a first port call added to the op promise after a direct Native call", async () => {
    const { backend, recorder, recordedRun } = fixture();
    const { runId, transact } = await recordedRun();
    const refused = vi.fn();
    await transact((expectedVersion) => {
      const result = backend
        .agentRunOpenApproval({ ...approval, expectedVersion })
        .then((json) => JSON.parse(json) as AgentRunState);
      void result.then(() => recorder.getPendingApproval(runId)).catch(refused);
      return result;
    });
    expect(refused).toHaveBeenCalledExactlyOnceWith(
      new Error("AGENT_RUN_REENTRANT_TRANSACTION"),
    );
    expect(backend.agentRunGetPendingApproval).not.toHaveBeenCalled();
  });

  it("allows the first port call while an asynchronous transaction is pending", async () => {
    const { backend, recorder, recordedRun } = fixture();
    const { transact } = await recordedRun();
    const ready = defer();
    const opening = transact(async (expectedVersion) => {
      await ready.promise;
      return recorder.openApproval({ ...approval, expectedVersion });
    });
    ready.release();
    expect(await opening).toMatchObject({
      status: "waiting_approval",
      version: 1,
    });
    expect(backend.agentRunOpenApproval).toHaveBeenCalledOnce();
  });

  // Contract-level tests with a fake Native backend.
  describe("transaction admission during a workspace switch", () => {
    it("切替の受付を閉じた時点で、解決済みの回を失効させる", async () => {
      const { recorder, recordedRun } = fixture();
      const first = await recordedRun();
      expect(first.isCurrent()).toBe(true);
      for (const key of [
        { ...response, senderId: response.senderId + 1 },
        { ...response, projectId: "別の作品" },
        { ...response, executionId: "別の応答" },
      ]) {
        expect(recorder.resolveRun(key)).toEqual({ kind: "unrecorded" });
      }
      const switching = recorder.beginSwitch("workspace_switched");
      expect(first.isCurrent()).toBe(false);
      await (await switching).resume(true);
      const second = await recordedRun({
        ...response,
        operationId: "切替後の回",
        chatSessionId: "切替後の会話",
      });
      expect(second.isCurrent()).toBe(true);
      expect(first.isCurrent()).toBe(false);
    });

    it("drains an awaiting op before interrupting the Run", async () => {
      const { backend, recorder, recordedRun } = fixture();
      const { transact } = await recordedRun();
      const entered = defer();
      const release = defer();
      const opening = transact(async (expectedVersion) => {
        entered.release();
        await release.promise;
        return recorder.openApproval({ ...approval, expectedVersion });
      });
      await entered.promise;
      const switching = recorder.interruptForSwitch("workspace_switched");
      release.release();

      await expect(opening).resolves.toMatchObject({
        status: "waiting_approval",
      });
      await expect(switching).resolves.toEqual([]);
      expect(backend.agentRunOpenApproval).toHaveBeenCalledBefore(
        backend.agentRunInterrupt,
      );
      expect(backend.agentRunInterrupt).toHaveBeenCalledExactlyOnceWith({
        runId: approval.runId,
        version: 1,
        expectedStatus: "waiting_approval",
        reason: "workspace_switched",
      });
    });

    it("drains a transaction queued behind another transaction", async () => {
      const { backend, recorder, recordedRun, rows } = fixture();
      const { runId, transact } = await recordedRun();
      const entered = defer();
      const release = defer();
      const first = transact(async () => {
        entered.release();
        await release.promise;
        return rows.get(runId)!;
      });
      await entered.promise;
      const queued = vi.fn((expectedVersion: number) =>
        recorder.openApproval({ ...approval, expectedVersion }),
      );
      const opening = transact(queued);
      const switching = recorder.interruptForSwitch("workspace_switched");
      expect(queued).not.toHaveBeenCalled();
      release.release();

      await first;
      await expect(opening).resolves.toMatchObject({
        status: "waiting_approval",
      });
      await expect(switching).resolves.toEqual([]);
      expect(backend.agentRunOpenApproval).toHaveBeenCalledBefore(
        backend.agentRunInterrupt,
      );
    });

    it("drains a transaction preparing with a Native status read", async () => {
      const { backend, recorder, recordedRun } = fixture();
      const { transact } = await recordedRun();
      await expect(
        transact(() => Promise.reject(new Error("refresh required"))),
      ).rejects.toThrow("refresh required");
      const entered = defer();
      const release = defer();
      const readStatus = backend.agentRunGetStatus.getMockImplementation()!;
      backend.agentRunGetStatus.mockImplementationOnce(async (payload) => {
        entered.release();
        await release.promise;
        return readStatus(payload);
      });
      const opening = transact((expectedVersion) =>
        recorder.openApproval({ ...approval, expectedVersion }),
      );
      await entered.promise;
      const switching = recorder.interruptForSwitch("workspace_switched");
      release.release();

      await expect(opening).resolves.toMatchObject({
        status: "waiting_approval",
      });
      await expect(switching).resolves.toEqual([]);
      expect(backend.agentRunOpenApproval).toHaveBeenCalledBefore(
        backend.agentRunInterrupt,
      );
    });

    it("rejects new transactions and calls outside an admitted transaction", async () => {
      const { backend, recorder, recordedRun } = fixture();
      const { runId, transact } = await recordedRun();
      const switching = recorder.interruptForSwitch("workspace_switched");
      const op = vi.fn();

      await expect(transact(op)).rejects.toThrow("AGENT_RUN_QUIESCING");
      await expect(
        recorder.openApproval({ ...approval, expectedVersion: 0 }),
      ).rejects.toThrow("AGENT_RUN_QUIESCING");
      await expect(recorder.getPendingApproval(runId)).rejects.toThrow(
        "AGENT_RUN_QUIESCING",
      );
      await switching;
      expect(op).not.toHaveBeenCalled();
      expect(backend.agentRunOpenApproval).not.toHaveBeenCalled();
      expect(backend.agentRunGetPendingApproval).not.toHaveBeenCalled();
    });

    it("rejects a second port call after admission closes", async () => {
      const { backend, recorder, recordedRun } = fixture();
      const { runId, transact } = await recordedRun();
      const entered = defer();
      const release = defer();
      const transaction = transact(async (expectedVersion) => {
        const opened = await recorder.openApproval({
          ...approval,
          expectedVersion,
        });
        entered.release();
        await release.promise;
        await expect(recorder.getPendingApproval(runId)).rejects.toThrow(
          "AGENT_RUN_QUIESCING",
        );
        return opened;
      });
      await entered.promise;
      const switching = recorder.interruptForSwitch("workspace_switched");
      release.release();

      await transaction;
      await switching;
      expect(backend.agentRunGetPendingApproval).not.toHaveBeenCalled();
    });

    it("rejects a continuation after the op has returned", async () => {
      const { backend, recorder, recordedRun, rows } = fixture();
      const { runId, transact } = await recordedRun();
      const resume = defer();
      let read!: Promise<unknown>;
      await transact(async () => {
        read = resume.promise.then(() => recorder.getPendingApproval(runId));
        return rows.get(runId)!;
      });
      const switching = recorder.interruptForSwitch("workspace_switched");
      resume.release();

      await expect(read).rejects.toThrow("AGENT_RUN_QUIESCING");
      await switching;
      expect(backend.agentRunGetPendingApproval).not.toHaveBeenCalled();
    });

    it("drains the first pending approval read only", async () => {
      const { backend, recorder, recordedRun } = fixture();
      const { runId, transact } = await recordedRun();
      const opened = await recorder.openApproval({
        ...approval,
        expectedVersion: 0,
      });
      const release = defer();
      const reading = transact(async () => {
        await release.promise;
        await expect(recorder.getPendingApproval(runId)).resolves.toMatchObject(
          {
            interactionId: approval.interactionId,
            version: 2,
          },
        );
        await expect(
          recorder.decideApproval({
            runId,
            interactionId: approval.interactionId,
            interactionVersion: 2,
            expectedVersion: opened.version,
            decision: "approved",
          }),
        ).rejects.toThrow("AGENT_RUN_QUIESCING");
        return opened;
      });
      const switching = recorder.interruptForSwitch("workspace_switched");
      release.release();

      await reading;
      await switching;
      expect(backend.agentRunGetPendingApproval).toHaveBeenCalledOnce();
      expect(backend.agentRunDecideApproval).not.toHaveBeenCalled();
    });

    it.each(["open", "read"])(
      "rejects an admitted %s when recording is disabled",
      async (operation) => {
        const { backend, recorder, recordedRun, rows, disable } = fixture();
        const { runId, transact } = await recordedRun();
        const entered = defer();
        const release = defer();
        const transaction = transact(async (expectedVersion) => {
          entered.release();
          await release.promise;
          if (operation === "open")
            return recorder.openApproval({ ...approval, expectedVersion });
          await recorder.getPendingApproval(runId);
          return rows.get(runId)!;
        });
        await entered.promise;
        const switching = recorder.interruptForSwitch("workspace_switched");
        disable();
        release.release();

        await expect(transaction).rejects.toThrow("AGENT_RUN_NOT_RECORDING");
        await expect(switching).resolves.toEqual([]);
        expect(backend.agentRunGetPendingApproval).not.toHaveBeenCalled();
        expect(backend.agentRunOpenApproval).not.toHaveBeenCalled();
        expect(backend.agentRunInterrupt).not.toHaveBeenCalled();
      },
    );

    it.each(["open", "read"])(
      "rejects a cross-Run %s during a switch before Native",
      async (operation) => {
        const { backend, recorder, recordedRun } = fixture();
        const { transact } = await recordedRun();
        await recorder.start({
          ...turn,
          operationId: "other",
          chatSessionId: "other",
        });
        const release = defer();
        const transaction = transact(async (expectedVersion) => {
          await release.promise;
          if (operation === "open")
            return recorder.openApproval({
              ...approval,
              runId: "run-2",
              expectedVersion,
            });
          await recorder.getPendingApproval("run-2");
          return {
            runId: "run-1",
            version: expectedVersion,
            status: "running",
          };
        });
        const switching = recorder.interruptForSwitch("workspace_switched");
        release.release();

        await expect(transaction).rejects.toThrow();
        await switching;
        expect(backend.agentRunOpenApproval).not.toHaveBeenCalled();
        expect(backend.agentRunGetPendingApproval).not.toHaveBeenCalled();
      },
    );
  });

  it("rejects a stale transaction result when the admitted approval finishes after the callback", async () => {
    const { backend, recorder, recordedRun, rows } = fixture();
    const { runId, transact } = await recordedRun();
    const previous = rows.get(runId)!;
    const entered = defer();
    const release = defer();
    const nativeOpen = backend.agentRunOpenApproval.getMockImplementation()!;
    backend.agentRunOpenApproval.mockImplementationOnce(async (payload) => {
      entered.release();
      await release.promise;
      return nativeOpen(payload);
    });

    const transaction = transact(async (expectedVersion) => {
      void recorder.openApproval({ ...approval, expectedVersion });
      await entered.promise;
      return previous;
    });
    await entered.promise;
    const next = recorder.beginFinalizing(
      turn,
      "completed",
      turn.assistantMessageId,
    );
    release.release();
    const [outcome, finalizing] = await Promise.allSettled([transaction, next]);
    expect(outcome).toMatchObject({
      status: "rejected",
      reason: new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH"),
    });
    expect(finalizing).toMatchObject({
      status: "fulfilled",
      value: { runId, status: "finalizing", version: 2 },
    });
    expect(backend.agentRunOpenApproval).toHaveBeenCalledOnce();
    expect(backend.agentRunGetStatus).toHaveBeenCalledExactlyOnceWith({
      runId,
    });
    expect(backend.agentRunBeginFinalizing).toHaveBeenCalledExactlyOnceWith({
      runId,
      version: 1,
      expectedStatus: "waiting_approval",
      target: "completed",
      assistantMessageId: turn.assistantMessageId,
    });
  });

  it("queues finalization behind a standalone openApproval", async () => {
    const { backend, recorder, recordedRun } = fixture();
    const { transact } = await recordedRun();
    const entered = defer();
    const release = defer();
    const nativeOpen = backend.agentRunOpenApproval.getMockImplementation()!;
    backend.agentRunOpenApproval.mockImplementationOnce(async (payload) => {
      entered.release();
      await release.promise;
      return nativeOpen(payload);
    });
    const opened = recorder.openApproval({ ...approval, expectedVersion: 0 });
    await entered.promise;
    const finalizing = recorder.beginFinalizing(
      turn,
      "completed",
      turn.assistantMessageId,
    );
    const finish = recorder.finishFinalizing(turn);
    const op = vi.fn();
    const queued = transact(op);
    const queuedRejection =
      expect(queued).rejects.toThrow("AGENT_RUN_TERMINAL");
    release.release();
    expect(await opened).toMatchObject({
      version: 1,
      status: "waiting_approval",
    });
    expect(await finalizing).toMatchObject({
      version: 2,
      status: "finalizing",
    });
    expect(await finish).toMatchObject({ version: 3, status: "completed" });
    await queuedRejection;
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
    expect(op).not.toHaveBeenCalled();
    expect(backend.agentRunGetStatus).not.toHaveBeenCalled();
  });

  it("rejects an issued handle once finalizing starts", async () => {
    const { recorder, recordedRun } = fixture();
    const { transact } = await recordedRun();
    await recorder.beginFinalizing(turn, "completed", turn.assistantMessageId);
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
    const op = vi.fn();
    await expect(transact(op)).rejects.toThrow();
    expect(op).not.toHaveBeenCalled();
  });

  it("serializes transactions, refreshes a failed version and allows port calls inside a transaction", async () => {
    const { backend, recorder, recordedRun } = fixture();
    const { runId, transact } = await recordedRun();
    const opened = defer();
    const release = defer();
    const nativeOpen = backend.agentRunOpenApproval.getMockImplementation()!;
    backend.agentRunOpenApproval.mockImplementationOnce(async (payload) => {
      opened.release();
      await release.promise;
      return nativeOpen(payload);
    });
    const first = transact((expectedVersion) =>
      recorder.openApproval({ ...approval, expectedVersion }),
    );
    await opened.promise;
    const decide = vi.fn((expectedVersion: number) =>
      recorder.decideApproval({
        runId,
        expectedVersion,
        interactionId: approval.interactionId,
        interactionVersion: 0,
        decision: "approved",
      }),
    );
    const second = transact(decide);
    expect(decide).not.toHaveBeenCalled();
    release.release();
    expect(await first).toMatchObject({
      version: 1,
      status: "waiting_approval",
      interactionVersion: 0,
    });
    expect(await second).toMatchObject({ version: 2, status: "running" });
    expect(decide).toHaveBeenCalledExactlyOnceWith(1);

    const failing = vi.fn(async () => {
      throw new Error("failed transaction");
    });
    await expect(transact(failing)).rejects.toThrow("failed transaction");
    expect(failing).toHaveBeenCalledExactlyOnceWith(2);
    expect(backend.agentRunGetStatus).not.toHaveBeenCalled();
    expect(
      await transact((expectedVersion) =>
        recorder.openApproval({ ...approval, expectedVersion }),
      ),
    ).toMatchObject({ version: 3 });
    expect(backend.agentRunGetStatus).toHaveBeenCalledExactlyOnceWith({
      runId,
    });
    expect(await recorder.getPendingApproval(runId)).toEqual({
      interactionId: approval.interactionId,
      executionId: approval.executionId,
      version: 2,
      targetBasis: null,
      toolCallId: "write-1",
      toolName: "write",
      argsDigest: "gate-digest",
    });

    const interaction = {
      runId,
      interactionId: approval.interactionId,
      interactionVersion: 2,
    };
    await transact((expectedVersion) =>
      recorder.invalidateApproval({
        ...interaction,
        expectedVersion,
        outcome: "expired",
      }),
    );
    expect(backend.agentRunInvalidateApproval).toHaveBeenCalledExactlyOnceWith({
      ...interaction,
      runVersion: 3,
      invalidation: "expired",
    });
    await transact((expectedVersion) =>
      recorder.openApproval({ ...approval, expectedVersion }),
    );
    expect(
      await transact((expectedVersion) =>
        recorder.interruptForApprovalTimeout({ runId, expectedVersion }),
      ),
    ).toMatchObject({
      version: 6,
      status: "interrupted",
    });
    expect(backend.agentRunInterrupt).toHaveBeenCalledExactlyOnceWith({
      runId,
      version: 5,
      expectedStatus: "waiting_approval",
      reason: "approval_timeout",
    });
  });

  it.each(["interrupt", "interruptAll", "interruptSender"] as const)(
    "recovers persisted finalizing messages through %s",
    async (method) => {
      const readTurnPersistence = vi.fn().mockResolvedValue({
        userMessageComplete: true,
        assistantMessageComplete: true,
      });
      const { backend, recorder, rows } = fixture(readTurnPersistence);
      await recorder.start(turn);
      await recorder.beginFinalizing(
        turn,
        "user_stop",
        turn.assistantMessageId,
      );
      const reason = "renderer_lost";
      if (method === "interrupt") {
        expect(await recorder.interrupt(turn, reason)).toMatchObject({
          status: "cancelled",
          version: 2,
        });
      } else {
        const failures =
          method === "interruptAll"
            ? await recorder.interruptAll(reason)
            : await recorder.interruptSender(turn.senderId, reason);
        expect(failures).toEqual([]);
      }
      expect(rows.get("run-1")?.status).toBe("cancelled");
      expect(readTurnPersistence).toHaveBeenCalledExactlyOnceWith({
        projectId: turn.projectId,
        chatSessionId: turn.chatSessionId,
        userMessageId: turn.userMessageId,
        assistantMessageId: turn.assistantMessageId,
      });
      expect(backend.agentRunRecoverFinalizing).toHaveBeenCalledExactlyOnceWith(
        {
          runId: "run-1",
          version: 1,
          reason,
          userMessageComplete: true,
          assistantMessageComplete: true,
        },
      );
    },
  );

  it("interrupts the batch snapshot and reports every Run that did not settle", async () => {
    const readTurnPersistence = vi
      .fn()
      .mockRejectedValue(new Error("read failed"));
    const { backend, recorder, rows } = fixture(readTurnPersistence);
    const otherTurn = (
      operationId: string,
      senderId: number = turn.senderId,
    ) => ({
      ...turn,
      operationId,
      chatSessionId: operationId,
      senderId,
    });
    const saving = otherTurn("saving");
    const stop = otherTurn("stop");
    const other = otherTurn("elsewhere", 9);
    const finished = otherTurn("finished");
    for (const input of [turn, saving, stop, other, finished])
      await recorder.start(input);
    await recorder.beginFinalizing(
      saving,
      "completed",
      saving.assistantMessageId,
    );
    await recorder.beginFinalizing(stop, "user_stop", stop.assistantMessageId);
    await recorder.finishWithoutMessages(finished, "user_stop");
    const entered = defer();
    const release = defer();
    backend.agentRunInterrupt.mockImplementationOnce(async () => {
      entered.release();
      await release.promise;
      throw new Error("AGENT_RUN_OWNER_MISMATCH");
    });

    const interrupting = recorder.interruptSender(
      turn.senderId,
      "renderer_lost",
    );
    await entered.promise;
    const late = otherTurn("late");
    await recorder.start(late);
    release.release();
    expect(await interrupting).toEqual(["run-1", "run-3"]);
    expect(rows.get("run-1")?.status).toBe("running");
    expect(rows.get("run-2")?.status).toBe("interrupted");
    expect(rows.get("run-3")?.status).toBe("finalizing");
    expect(rows.get("run-4")?.status).toBe("running");
    expect(rows.get("run-6")?.status).toBe("running");
    expect(backend.agentRunRecoverFinalizing.mock.calls).toEqual(
      ["run-2", "run-3"].map((runId) => [
        {
          runId,
          version: 1,
          reason: "renderer_lost",
          userMessageComplete: false,
          assistantMessageComplete: false,
        },
      ]),
    );
    expect(await recorder.interruptAll("workspace_switched")).toEqual([
      "run-3",
    ]);
    expect([...rows.values()].map(({ status }) => status)).toEqual([
      "interrupted",
      "interrupted",
      "finalizing",
      "interrupted",
      "cancelled",
      "interrupted",
    ]);
    expect(backend.agentRunInterrupt).toHaveBeenCalledTimes(4);
    expect(backend.agentRunRecoverFinalizing).toHaveBeenLastCalledWith({
      runId: "run-3",
      version: 1,
      reason: "workspace_switched",
      userMessageComplete: false,
      assistantMessageComplete: false,
    });
  });

  it.each([
    { capabilityState: "consumed" } as const,
    { executionState: "committed" } as const,
    { executionState: "failed" } as const,
  ])("古い grant は同じ鍵の別の回を更新できない %o", async (update) => {
    const { backend, recorder, recordedRun, rows } = fixture();
    const key = {
      executionId: response.executionId,
      toolCallId: approval.toolCallId,
    };
    const first = await recordedRun();
    await recorder.updateToolCall(first.runId, key, {
      capabilityState: "issued",
      mainOwnedProvenanceId: "old-provenance",
    });
    recorder.forgetAll();
    rows.clear();
    const second = await recordedRun();
    await recorder.updateToolCall(second.runId, key, {
      capabilityState: "issued",
      mainOwnedProvenanceId: "new-provenance",
    });
    backend.agentRunUpdateToolCall.mockClear();
    const stale = { ...update, expectedProvenanceId: "old-provenance" };
    await expect(
      recorder.updateToolCall(second.runId, key, stale),
    ).rejects.toThrow();
    expect(backend.agentRunUpdateToolCall).not.toHaveBeenCalled();
    const current = { ...update, expectedProvenanceId: "new-provenance" };
    await recorder.updateToolCall(second.runId, key, current);
    expect(backend.agentRunUpdateToolCall).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ runId: second.runId, ...key, ...update }),
    );
  });

  it("revokes interrupted execution handles for the same sender", async () => {
    const { recorder, recordedRun } = fixture();
    const { transact } = await recordedRun();
    expect(
      await recorder.interruptSender(turn.senderId, "renderer_lost"),
    ).toEqual([]);
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
    const op = vi.fn();
    await expect(transact(op)).rejects.toThrow();
    expect(op).not.toHaveBeenCalled();
  });

  it.each(["split", "single"])(
    "handles a start during interruption with the %s switch sequence",
    async (sequence) => {
      const { backend, recorder, recordedRun, rows } = fixture();
      await recordedRun();
      const entered = defer();
      const release = defer();
      const nativeInterrupt =
        backend.agentRunInterrupt.getMockImplementation()!;
      backend.agentRunInterrupt.mockImplementationOnce(async (payload) => {
        entered.release();
        await release.promise;
        return nativeInterrupt(payload);
      });
      const split = sequence === "split";
      const interrupting = split
        ? recorder.interruptAll("workspace_switched")
        : recorder.interruptForSwitch("workspace_switched");
      await entered.promise;
      const late = await recorder.start({
        ...turn,
        operationId: "late",
        chatSessionId: "late",
      });
      release.release();
      expect(await interrupting).toEqual([]);
      if (split) await recorder.quiesce();
      recorder.forgetAll();
      expect(rows.get("run-1")?.status).toBe("interrupted");
      if (split) {
        expect(late).toEqual({ kind: "recorded", runId: "run-2" });
        expect(rows.get("run-2")?.status).toBe("running");
      } else {
        expect(late).toEqual({ kind: "unrecorded", cause: "other" });
        expect(rows.has("run-2")).toBe(false);
      }
    },
  );

  it("closes admission, drains pending calls and interrupts all Runs before forgetting", async () => {
    const { backend, recorder, recordedRun, rows } = fixture();
    const { runId, transact } = await recordedRun();
    const startEntered = defer();
    const startRelease = defer();
    const nativeStart = backend.agentRunStart.getMockImplementation()!;
    backend.agentRunStart.mockImplementationOnce(async (payload) => {
      startEntered.release();
      await startRelease.promise;
      return nativeStart(payload);
    });
    const updateEntered = defer();
    const updateRelease = defer();
    backend.agentRunUpdateToolCall.mockImplementationOnce(async () => {
      updateEntered.release();
      await updateRelease.promise;
      return "null";
    });
    const other = { ...turn, operationId: "other", chatSessionId: "other" };
    const starting = recorder.start(other);
    const updating = recorder.updateToolCall(runId, approval, {});
    await Promise.all([startEntered.promise, updateEntered.promise]);
    const reading = recorder.getPendingApproval(runId);
    const settled = vi.fn();
    const draining = recorder
      .interruptForSwitch("workspace_switched")
      .then(settled);
    const refused = "AGENT_RUN_QUIESCING";
    expect(
      await recorder.start({
        ...turn,
        operationId: "late",
        chatSessionId: "late",
      }),
    ).toEqual({ kind: "unrecorded", cause: "other" });
    expect(await recorder.recordResponse(response)).toBe("failed");
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
    await expect(recorder.appendToolCalls(runId, [])).rejects.toThrow(refused);
    await expect(recorder.getPendingApproval(runId)).rejects.toThrow(refused);
    const op = vi.fn();
    await expect(transact(op)).rejects.toThrow(refused);
    expect(op).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    expect(backend.agentRunGetPendingApproval).not.toHaveBeenCalled();
    expect(backend.agentRunInterrupt).not.toHaveBeenCalled();
    startRelease.release();
    expect(await starting).toEqual({ kind: "recorded", runId: "run-2" });
    expect(settled).not.toHaveBeenCalled();
    expect(backend.agentRunInterrupt).not.toHaveBeenCalled();
    updateRelease.release();
    await updating;
    expect(await reading).toBeNull();
    await draining;
    expect(settled).toHaveBeenCalledExactlyOnceWith([]);
    expect([...rows.values()].map(({ status }) => status)).toEqual([
      "interrupted",
      "interrupted",
    ]);
    rows.clear();
    recorder.forgetAll();
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
    await expect(transact(op)).rejects.toThrow("AGENT_RUN_WORKSPACE_CHANGED");
    expect(await recorder.start(turn)).toEqual({
      kind: "recorded",
      runId: "run-3",
    });
  });

  it("reports Runs that could not be interrupted for the switch", async () => {
    const { backend, recorder, recordedRun, rows } = fixture();
    await recordedRun();
    await recorder.start({
      ...turn,
      operationId: "other",
      chatSessionId: "other",
    });
    backend.agentRunInterrupt.mockRejectedValueOnce(
      new Error("AGENT_RUN_OWNER_MISMATCH"),
    );
    const switching = recorder.interruptForSwitch("workspace_switched");
    expect(recorder.interruptForSwitch("workspace_switched")).toBe(switching);
    expect(await switching).toEqual(["run-1"]);
    expect(rows.get("run-2")?.status).toBe("interrupted");
    expect(await recorder.interruptForSwitch("workspace_switched")).toEqual([]);
    expect(rows.get("run-1")?.status).toBe("interrupted");
  });

  describe("workspace switch lease", () => {
    it("T1 keeps live Run bindings when a switch is cancelled", async () => {
      const { backend, recorder, recordedRun } = fixture();
      const { runId } = await recordedRun();
      backend.agentRunInterrupt.mockRejectedValueOnce(
        new Error("AGENT_RUN_OWNER_MISMATCH"),
      );

      const lease = await recorder.beginSwitch("workspace_switched");
      expect(lease.unsettled).toEqual([runId]);
      expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
      await lease.resume(false);

      expect(recorder.resolveRun(resolveInput)).toMatchObject({
        kind: "recorded",
        runId,
      });
      expect(await recorder.start(turn)).toEqual({ kind: "recorded", runId });
      expect(backend.agentRunStart).toHaveBeenCalledTimes(1);
      expect((await recorder.start(switchResponse("new-chat"))).kind).toBe(
        "recorded",
      );
    });

    it("T2 reopens admission after a switch interrupts every Run", async () => {
      const { recorder, recordedRun, rows, warn } = fixture();
      const { runId } = await recordedRun();
      const lease = await recorder.beginSwitch("workspace_switched");
      expect(lease.unsettled).toEqual([]);
      expect(rows.get(runId)?.status).toBe("interrupted");
      await lease.resume(false);
      // Native counts interrupted Runs as unfinished and requires supersede.
      expect(
        await recorder.start({ ...turn, operationId: "next-turn" }),
      ).toEqual({ kind: "unrecorded", cause: "conversation_busy" });
      expect(warn).toHaveBeenCalledWith(
        "run-2 AGENT_RUN_UNFINISHED_SESSION_EXISTS",
      );
      expect(
        await recorder.start({
          ...turn,
          operationId: "replacement",
          supersede: runId,
        }),
      ).toEqual({ kind: "recorded", runId: "run-3" });
      expect(rows.get(runId)?.status).toBe("discarded");
    });

    it.each([false, true])(
      "T3 discards old bindings on success and ignores stale resume(%s)",
      async (staleSuccess) => {
        const { backend, recorder, recordedRun, rows } = fixture();
        const { runId, transact } = await recordedRun();
        backend.agentRunInterrupt.mockRejectedValue(
          new Error("AGENT_RUN_OWNER_MISMATCH"),
        );
        const [lease, stale] = await Promise.all([
          recorder.beginSwitch("workspace_switched"),
          recorder.beginSwitch("workspace_switched"),
        ]);
        expect(lease.unsettled).toEqual([runId]);
        expect(backend.agentRunInterrupt).toHaveBeenCalledTimes(1);
        rows.clear();
        await lease.resume(true);
        expect(recorder.resolveRun(resolveInput)).toEqual({
          kind: "unrecorded",
        });
        await expect(transact(vi.fn())).rejects.toThrow(
          "AGENT_RUN_WORKSPACE_CHANGED",
        );
        const newRun = await recordedRun();
        expect(newRun.runId).not.toBe(runId);

        const current = await recorder.beginSwitch("workspace_switched");
        await stale.resume(staleSuccess);
        expect((await recorder.start(turn)).kind).toBe("unrecorded");
        await current.resume(false);
        expect(recorder.resolveRun(resolveInput)).toMatchObject({
          kind: "recorded",
          runId: newRun.runId,
        });
      },
    );

    it("T4 consumes each lease once", async () => {
      const { recorder } = fixture();
      const first = await recorder.beginSwitch("workspace_switched");
      const second = await recorder.beginSwitch("workspace_switched");
      await first.resume(false);
      await first.resume(false);
      expect((await recorder.start(turn)).kind).toBe("unrecorded");

      await second.resume(true);
      const current = await recorder.beginSwitch("workspace_switched");
      await second.resume(false);
      expect((await recorder.start(turn)).kind).toBe("unrecorded");
      await current.resume(false);
      expect((await recorder.start(turn)).kind).toBe("recorded");
    });

    it("T5 waits for the last overlapping lease before reopening", async () => {
      const { recorder } = fixture();
      const first = await recorder.beginSwitch("workspace_switched");
      const second = await recorder.beginSwitch("workspace_switched");
      await first.resume(false);
      expect((await recorder.start(turn)).kind).toBe("unrecorded");
      await second.resume(false);
      expect((await recorder.start(turn)).kind).toBe("recorded");
    });

    it.each([
      "response",
      "port update",
      "approval read",
      "transaction",
    ] as const)("T6 marks only active Runs refused at %s", async (call) => {
      const { backend, recorder, recordedRun, rows } = fixture();
      const { runId, transact } = await recordedRun();
      await recorder.openApproval({ ...approval, runId, expectedVersion: 0 });
      const interrupted = switchResponse("interrupted");
      const finalizing = switchResponse("finalizing");
      const terminal = switchResponse("terminal");
      const interruptedRun = await recordedRun(interrupted);
      const untouched = await recordedRun(switchResponse("untouched"));
      await recordedRun(finalizing);
      await recorder.beginFinalizing(finalizing, "user_stop", "assistant");
      await recordedRun(terminal);
      await recorder.finishWithoutMessages(terminal, "user_stop");
      const interrupt = backend.agentRunInterrupt.getMockImplementation()!;
      backend.agentRunInterrupt.mockImplementation(async (payload) => {
        if ((payload as Payload).runId === interruptedRun.runId) {
          return interrupt(payload);
        }
        throw new Error("AGENT_RUN_OWNER_MISMATCH");
      });

      const lease = await recorder.beginSwitch("workspace_switched");
      const refused = "AGENT_RUN_QUIESCING";
      const op = vi.fn();
      switch (call) {
        case "response":
          expect(await recorder.recordResponse(response)).toBe("failed");
          break;
        case "port update":
          await expect(
            recorder.updateToolCall(runId, approval, {}),
          ).rejects.toThrow(refused);
          break;
        case "approval read":
          await expect(recorder.getPendingApproval(runId)).rejects.toThrow(
            refused,
          );
          break;
        case "transaction":
          await expect(transact(op)).rejects.toThrow(refused);
          expect(op).not.toHaveBeenCalled();
          break;
      }
      for (const input of [interrupted, finalizing, terminal]) {
        expect(await recorder.recordResponse(input)).toBe("failed");
      }
      await expect(
        recorder.updateToolCall("unknown-run", approval, {}),
      ).rejects.toThrow(refused);
      await expect(
        recorder.recordSubagentExecution(switchResponse("untouched")),
      ).rejects.toThrow(refused);
      await expect(
        recorder.finishFinalizing(switchResponse("untouched")),
      ).rejects.toThrow(refused);
      expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
      await lease.resume(false);

      expect(rows.get(untouched.runId)?.status).toBe("running");
      expect(backend.agentRunMarkNotResumable).toHaveBeenCalledExactlyOnceWith({
        runId,
        reason: "ledger_write_failed",
        expectedStatus: "waiting_approval",
      });
    });

    it("does not queue a resume mark for a mismatched chatMessageId during a switch", async () => {
      const { backend, recorder } = fixture();
      await recorder.start(turn);
      backend.agentRunInterrupt.mockRejectedValueOnce(
        new Error("AGENT_RUN_OWNER_MISMATCH"),
      );
      const lease = await recorder.beginSwitch("workspace_switched");
      expect(lease.unsettled).toEqual(["run-1"]);
      expect(
        await recorder.recordResponse({
          ...response,
          chatMessageId: "other-assistant",
        }),
      ).toBe("failed");
      await lease.resume(false);
      expect(backend.agentRunMarkNotResumable).not.toHaveBeenCalled();
      expect(await recorder.recordResponse(response)).toBe("recorded");
    });

    it("T7 admits another Run while a resume mark is pending", async () => {
      const { backend, recorder, recordedRun } = fixture();
      const admitted = switchResponse("admitted");
      const laterRefused = switchResponse("later-refused");
      const first = await recordedRun();
      const other = await recordedRun(admitted);
      const later = await recordedRun(laterRefused);
      backend.agentRunInterrupt.mockRejectedValue(
        new Error("AGENT_RUN_OWNER_MISMATCH"),
      );
      const lease = await recorder.beginSwitch("workspace_switched");
      expect(await recorder.recordResponse(response)).toBe("failed");
      const entered = defer();
      const release = defer();
      const mark = backend.agentRunMarkNotResumable.getMockImplementation()!;
      backend.agentRunMarkNotResumable.mockImplementationOnce(
        async (payload) => {
          entered.release();
          await release.promise;
          return mark(payload);
        },
      );
      backend.agentRunAppendToolCalls.mockClear();

      const resuming = lease.resume(false);
      try {
        expect(recorder.resolveRun(admitted)).toMatchObject({
          kind: "recorded",
        });
        await entered.promise;
        expect(
          await recorder.recordResponse({
            ...admitted,
            executionId: "admitted-next",
            toolUses: [{ ...response.toolUses[0], id: "next-call" }],
          }),
        ).toBe("recorded");
        expect(backend.agentRunAppendToolCalls).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ runId: other.runId }),
        );
        const switching = recorder.beginSwitch("workspace_switched");
        expect(await recorder.recordResponse(laterRefused)).toBe("failed");
        expect(
          backend.agentRunMarkNotResumable,
        ).toHaveBeenCalledExactlyOnceWith({
          runId: first.runId,
          reason: "ledger_write_failed",
          expectedStatus: "running",
        });
        release.release();
        await resuming;
        await (await switching).resume(false);
        expect(backend.agentRunMarkNotResumable).toHaveBeenCalledTimes(2);
        expect(backend.agentRunMarkNotResumable).toHaveBeenLastCalledWith({
          runId: later.runId,
          reason: "ledger_write_failed",
          expectedStatus: "running",
        });
      } finally {
        release.release();
        await resuming;
      }
    });

    it("T8 refreshes status after a resume mark is rejected", async () => {
      const { backend, recorder, recordedRun, warn } = fixture();
      const { runId } = await recordedRun();
      backend.agentRunInterrupt.mockRejectedValueOnce(
        new Error("AGENT_RUN_OWNER_MISMATCH"),
      );
      const lease = await recorder.beginSwitch("workspace_switched");
      expect(await recorder.recordResponse(response)).toBe("failed");
      backend.agentRunMarkNotResumable.mockRejectedValueOnce(
        new Error("AGENT_RUN_VERSION_OR_STATUS_MISMATCH"),
      );
      warn.mockClear();

      await expect(lease.resume(false)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        `${runId} AGENT_RUN_VERSION_OR_STATUS_MISMATCH`,
      );
      backend.agentRunGetStatus.mockClear();
      expect(
        await recorder.recordResponse({
          ...response,
          executionId: "execution-next",
          toolUses: [{ ...response.toolUses[0], id: "next-call" }],
        }),
      ).toBe("recorded");
      expect(backend.agentRunGetStatus).toHaveBeenCalledExactlyOnceWith({
        runId,
      });
    });

    it("T9 releases admission when switch interruption throws", async () => {
      const { backend, isEnabled, recorder, recordedRun } = fixture();
      const { runId } = await recordedRun();
      const entered = defer();
      const release = defer();
      backend.agentRunUpdateToolCall.mockImplementationOnce(async () => {
        entered.release();
        await release.promise;
        return "null";
      });
      const writing = recorder.updateToolCall(runId, approval, {});
      await entered.promise;
      const switching = recorder.beginSwitch("workspace_switched");
      const error = new Error("availability check threw");
      isEnabled.mockImplementationOnce(() => {
        throw error;
      });
      release.release();
      await expect(switching).rejects.toBe(error);
      await writing;
      expect((await recorder.start(turn)).kind).toBe("recorded");
      const next = await recorder.beginSwitch("workspace_switched");
      await next.resume(false);
      expect((await recorder.start(turn)).kind).toBe("recorded");
    });

    it.each([false, true])(
      "T10 makes no Native calls with recording disabled and resume(%s)",
      async (success) => {
        const { backend, disable, isEnabled, recorder, recordedRun } =
          fixture();
        const { runId, transact } = await recordedRun();
        Object.values(backend).forEach((method) => method.mockClear());
        disable();

        const lease = await recorder.beginSwitch("workspace_switched");
        expect(lease.unsettled).toEqual([]);
        expect(await recorder.recordResponse(response)).toBe("failed");
        const refused = "AGENT_RUN_QUIESCING";
        await expect(
          recorder.updateToolCall(runId, approval, {}),
        ).rejects.toThrow(refused);
        await expect(recorder.getPendingApproval(runId)).rejects.toThrow(
          refused,
        );
        await expect(transact(vi.fn())).rejects.toThrow(refused);
        await lease.resume(success);
        expect((await recorder.start(turn)).kind).toBe("not_recording");
        Object.values(backend).forEach((method) =>
          expect(method).not.toHaveBeenCalled(),
        );

        if (!success) {
          const next = await recorder.beginSwitch("workspace_switched");
          isEnabled.mockReturnValue(true);
          await next.resume(false);
          Object.values(backend).forEach((method) =>
            expect(method).not.toHaveBeenCalled(),
          );
          expect(recorder.resolveRun(resolveInput)).toMatchObject({
            kind: "recorded",
            runId,
          });
        }
      },
    );

    it("T11 marks a refusal while the Run is starting", async () => {
      const { backend, recorder, rows } = fixture();
      const entered = defer();
      const release = defer();
      const nativeStart = backend.agentRunStart.getMockImplementation()!;
      backend.agentRunStart.mockImplementationOnce(async (payload) => {
        entered.release();
        await release.promise;
        return nativeStart(payload);
      });
      backend.agentRunInterrupt.mockRejectedValueOnce(
        new Error("AGENT_RUN_OWNER_MISMATCH"),
      );

      const starting = recorder.start(turn);
      await entered.promise;
      const switching = recorder.beginSwitch("workspace_switched");
      const result = await recorder.recordResponse(response);
      expect(backend.agentRunInterrupt).not.toHaveBeenCalled();
      release.release();
      expect(result).toBe("failed");
      expect(await starting).toEqual({ kind: "recorded", runId: "run-1" });
      const lease = await switching;
      expect(lease.unsettled).toEqual(["run-1"]);
      expect(rows.get("run-1")?.status).toBe("running");
      await lease.resume(false);

      expect(backend.agentRunMarkNotResumable).toHaveBeenCalledExactlyOnceWith({
        runId: "run-1",
        expectedStatus: "running",
        reason: "ledger_write_failed",
      });
    });

    it.each(["open", "read"] as const)(
      "T12 leaves the other Run unmarked after a cross-Run %s",
      async (operation) => {
        const { backend, recorder, recordedRun, rows } = fixture();
        const { runId, transact } = await recordedRun();
        const other = await recordedRun(switchResponse("other"));
        backend.agentRunInterrupt.mockRejectedValue(
          new Error("AGENT_RUN_OWNER_MISMATCH"),
        );
        const entered = defer();
        const release = defer();
        const transaction = transact(async (expectedVersion) => {
          const opened = await recorder.openApproval({
            ...approval,
            expectedVersion,
          });
          entered.release();
          await release.promise;
          const crossRun =
            operation === "open"
              ? recorder.openApproval({
                  ...approval,
                  runId: other.runId,
                  expectedVersion: 0,
                })
              : recorder.getPendingApproval(other.runId);
          await expect(crossRun).rejects.toThrow("AGENT_RUN_QUIESCING");
          await expect(recorder.getPendingApproval(runId)).rejects.toThrow(
            "AGENT_RUN_QUIESCING",
          );
          return opened;
        });
        await entered.promise;
        const switching = recorder.beginSwitch("workspace_switched");
        release.release();
        await transaction;
        const lease = await switching;
        expect(lease.unsettled).toEqual([runId, other.runId]);
        expect(rows.get(other.runId)?.status).toBe("running");
        await lease.resume(false);

        expect(backend.agentRunOpenApproval).toHaveBeenCalledOnce();
        expect(backend.agentRunGetPendingApproval).not.toHaveBeenCalled();
        expect(
          backend.agentRunMarkNotResumable,
        ).toHaveBeenCalledExactlyOnceWith({
          runId,
          expectedStatus: "waiting_approval",
          reason: "ledger_write_failed",
        });
      },
    );

    it("T13 rejects a lease whose workspace changed during interruption", async () => {
      const { backend, recorder, recordedRun } = fixture();
      const { runId } = await recordedRun();
      backend.agentRunInterrupt.mockRejectedValueOnce(
        new Error("AGENT_RUN_OWNER_MISMATCH"),
      );
      const first = await recorder.beginSwitch("workspace_switched");
      expect(first.unsettled).toEqual([runId]);
      const entered = defer();
      const release = defer();
      const interrupt = backend.agentRunInterrupt.getMockImplementation()!;
      backend.agentRunInterrupt.mockImplementationOnce(async (payload) => {
        entered.release();
        await release.promise;
        return interrupt(payload);
      });

      const switching = recorder.beginSwitch("workspace_switched");
      await entered.promise;
      await first.resume(true);
      release.release();

      await expect(switching).rejects.toThrow("AGENT_RUN_WORKSPACE_CHANGED");
    });
  });

  it("rejects pending and later transactions using a handle from the old workspace", async () => {
    const { backend, recorder, recordedRun, rows } = fixture();
    const { runId, transact } = await recordedRun();
    const entered = defer();
    const release = defer();
    const active = transact(async (version) => {
      entered.release();
      await release.promise;
      return { runId, version, status: "running" };
    });
    await entered.promise;
    const op = vi.fn();
    const queued = transact(op);
    rows.clear();
    recorder.forgetAll();
    expect(recorder.resolveRun(resolveInput)).toEqual({ kind: "unrecorded" });
    await expect(recorder.updateToolCall(runId, approval, {})).rejects.toThrow(
      "AGENT_RUN_NOT_FOUND",
    );
    await expect(transact(op)).rejects.toThrow("AGENT_RUN_WORKSPACE_CHANGED");
    release.release();
    await expect(active).rejects.toThrow("AGENT_RUN_WORKSPACE_CHANGED");
    await expect(queued).rejects.toThrow("AGENT_RUN_WORKSPACE_CHANGED");
    expect(await recorder.start(turn)).toEqual({
      kind: "recorded",
      runId: "run-2",
    });
    await expect(transact(op)).rejects.toThrow("AGENT_RUN_WORKSPACE_CHANGED");
    expect(op).not.toHaveBeenCalled();
    expect(backend.agentRunUpdateToolCall).not.toHaveBeenCalled();
  });
});

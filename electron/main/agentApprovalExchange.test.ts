import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentApprovalCard } from "../shared/agentApprovalWire.js";
import type {
  AgentApprovalCardFacts,
  AgentApprovalCardResult,
} from "./agentApprovalCard.js";
import { buildAgentApprovalCard } from "./agentApprovalCardDispatch.js";
import {
  AGENT_APPROVAL_CAPABILITY_TTL_MS,
  AGENT_APPROVAL_WAIT_TIMEOUT_MS,
  createAgentApprovalExchange,
  type AgentApprovalExchangeDependencies,
  type AgentApprovalPendingInfo,
  type AgentApprovalRequest,
  type AgentApprovalTarget,
  type AgentApprovalRunHandle,
} from "./agentApprovalExchange.js";
import { createAgentApprovalTargetReader } from "./agentApprovalTargetReader.js";
import type {
  AgentRunLedgerEntry,
  AgentRunState,
} from "./agentRunRecorderPort.js";
import { FakeAgentRunApprovalPort } from "./agentRunApprovalPort.fake.js";
import type { AgentEventDeleteExpected } from "./agentApprovalProtectedTools.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";

interface TestGrant {
  readonly capability: string;
  readonly mainOwnedProvenanceId: string;
}
type TestExchange = ReturnType<typeof createAgentApprovalExchange<TestGrant>>;

interface Timer {
  readonly ms: number;
  readonly callback: () => void;
  cancelled: boolean;
}

const defaultInput = { eventId: "event-1", title: "Updated" };
const defaultTarget: AgentApprovalTarget = {
  summary: "Update event event-1",
  basis: [{ sourceKind: "event", sourceId: "event-1", version: "v1" }],
  baseVersions: [{ id: "event-1", version: 7 }],
  expected: null,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeFixture(
  options: {
    readonly toolName?: string;
    readonly input?: Record<string, unknown>;
    readonly target?: AgentApprovalTarget | null;
    readonly observed?: AgentApprovalRequest["observed"];
    readonly isOwnerLive?: AgentApprovalExchangeDependencies<TestGrant>["isOwnerLive"];
    readonly isPolicyAllowed?: AgentApprovalExchangeDependencies<TestGrant>["isPolicyAllowed"];
    readonly inputDigest?: AgentApprovalExchangeDependencies<TestGrant>["inputDigest"];
    readonly readTarget?: AgentApprovalExchangeDependencies<TestGrant>["readTarget"];
    readonly buildCard?: AgentApprovalExchangeDependencies<TestGrant>["buildCard"];
    readonly now?: AgentApprovalExchangeDependencies<TestGrant>["now"];
    readonly onPending?: AgentApprovalExchangeDependencies<TestGrant>["onPending"];
    readonly prepareCapability?: AgentApprovalExchangeDependencies<TestGrant>["prepareCapability"];
    readonly setTimer?: AgentApprovalExchangeDependencies<TestGrant>["setTimer"];
  } = {},
) {
  const toolName = options.toolName ?? "update_event";
  const modelInput = options.input ?? defaultInput;
  const port = new FakeAgentRunApprovalPort();
  let version = port.createRunningRun("run-1").version;
  const run: AgentApprovalRunHandle = {
    runId: "run-1",
    async transact<T extends AgentRunState>(
      op: (version: number) => Promise<T>,
    ): Promise<T> {
      const state = await op(version);
      version = state.version;
      return state;
    },
  };
  const signal = new AbortController();
  const initialTarget = Object.hasOwn(options, "target")
    ? options.target!
    : defaultTarget;
  const observed = Object.hasOwn(options, "observed")
    ? options.observed!
    : initialTarget;
  const request: AgentApprovalRequest = {
    senderId: 11,
    projectId: "project-1",
    executionId: "execution-1",
    chatMessageId: "message-1",
    toolCallId: "call-1",
    toolName,
    model: "model-1",
    modelInput,
    observed,
    run,
    signal: signal.signal,
  };
  const timers: Timer[] = [];
  let pendingInfo: AgentApprovalPendingInfo | null = null;
  const pendingEntered = deferred<void>();
  const activated: TestGrant[] = [];
  const activationTtls: number[] = [];
  const revoked = vi.fn();
  const dependencies: AgentApprovalExchangeDependencies<TestGrant> = {
    port,
    acquireWait: () => vi.fn(),
    isOwnerLive: options.isOwnerLive,
    isPolicyAllowed: options.isPolicyAllowed ?? vi.fn(() => true),
    inputDigest: options.inputDigest ?? vi.fn(() => "digest-1"),
    readTarget:
      options.readTarget ??
      vi.fn(() =>
        options.target === undefined ? defaultTarget : options.target,
      ),
    buildCard: options.buildCard,
    now: options.now,
    prepareCapability:
      options.prepareCapability ??
      vi.fn((_request, _target) => {
        const grant = {
          capability: "cap-1",
          mainOwnedProvenanceId: "provenance-1",
        };
        return {
          grant,
          activate(ttlMs: number) {
            activationTtls.push(ttlMs);
            activated.push(grant);
          },
          revoke() {
            revoked();
            activated.splice(activated.indexOf(grant), 1);
          },
        };
      }),
    onPending:
      options.onPending ??
      vi.fn((info) => {
        pendingInfo = info;
        pendingEntered.resolve();
      }),
    setTimer:
      options.setTimer ??
      vi.fn((ms, callback) => {
        const timer = { ms, callback, cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      }),
    newId: vi.fn(() => "interaction-1"),
  };
  const exchange = createAgentApprovalExchange(dependencies);

  async function appendToolCall(runId = run.runId): Promise<void> {
    const entry: AgentRunLedgerEntry = {
      toolCallId: request.toolCallId,
      name: request.toolName,
      canonicalArgs: request.modelInput,
      argsDigest: "digest-1",
      executionId: request.executionId,
      chatMessageId: request.chatMessageId,
      mainOwnedProvenanceId: "",
      model: request.model ?? "",
      capabilityState: "not_issued",
      executionState: "pending",
    };
    await port.appendToolCalls(runId, [entry]);
  }

  return {
    activated,
    activationTtls,
    revoked,
    appendToolCall,
    dependencies,
    exchange,
    pendingEntered: pendingEntered.promise,
    get pendingInfo() {
      return pendingInfo;
    },
    get runVersion() {
      return version;
    },
    port,
    request,
    signal,
    timers,
    fireTimer() {
      const timer = timers[0];
      if (timer && !timer.cancelled) timer.callback();
    },
  };
}

it.each([true, false])(
  "回答後の列待ちは切り出しだけ。受付時刻は動かさない: %s",
  async (detached) => {
    let now = 0;
    const f = makeFixture({ now: () => now });
    if (detached) f.port.createRunningRun("run-1", "run-1", "mastra");
    await f.appendToolCall();
    const beforeApproval = vi.fn(async () => {
      expect(f.dependencies.readTarget).toHaveBeenCalledOnce();
      expect(f.dependencies.prepareCapability).not.toHaveBeenCalled();
      now += 40_000;
    });
    const completion = f.exchange.request({
      ...f.request,
      run: {
        ...f.request.run,
        ...(detached && { detached: true }),
        recordDetachedApprovalFailure: vi.fn(),
        beforeApproval,
      },
    });
    await f.pendingEntered;
    expect(beforeApproval).not.toHaveBeenCalled();
    expect(
      f.exchange.resolve({
        interactionId: f.pendingInfo!.interactionId,
        senderId: f.request.senderId,
        projectId: f.request.projectId,
        decision: "approved",
      }),
    ).toBe("accepted");
    await expect(completion).resolves.toMatchObject({ kind: "approved" });
    expect(beforeApproval).toHaveBeenCalledTimes(detached ? 1 : 0);
    expect(f.activationTtls).toEqual([detached ? 20_000 : 60_000]);
  },
);

async function participantApproval() {
  const sqlite = new DatabaseSync(":memory:");
  onTestFinished(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE events (id TEXT, project_id TEXT, version INTEGER);
    INSERT INTO events VALUES ('event-1', 'project-1', 7);
  `);
  const input = { eventId: "event-1", codexEntryIds: [] };
  const toolName = "set_event_participants";
  let hidden = false;
  const preview = vi.fn(async () => {
    const row = {
      codexEntryId: "entry-1",
      name: "Character",
      role: "lead",
      hidden,
    };
    return JSON.stringify({
      status: "preview",
      classification: "allow",
      eventTitle: "Event",
      eventVersion: 7,
      before: [row],
      after: hidden ? [{ ...row, retained: true }] : [],
    });
  });
  const readTarget = createAgentApprovalTargetReader({
    async readDb(sql, params) {
      return {
        rows: sqlite
          .prepare(sql)
          .all(...(params as never[]))
          .map((row) => Object.values(row)),
      };
    },
    eventPreviews: { backend: { agentEventParticipantsPreview: preview } },
  });
  const target = await readTarget({
    projectId: "project-1",
    toolName,
    modelInput: input,
  });
  if (!target) throw new Error("participant target is missing");
  return {
    options: {
      toolName,
      input,
      readTarget,
      target,
      buildCard: buildAgentApprovalCard,
    },
    target,
    preview,
    hideParticipant() {
      hidden = true;
    },
  };
}

describe("reopening a saved approval", () => {
  const query = {
    senderId: 11,
    projectId: "project-1",
    interactionId: "saved",
  };
  const card = {
    layout: "fields",
    toolName: "update_event",
    target: null,
    fields: [],
  } satisfies AgentApprovalCard;

  async function savedApproval(
    options: Parameters<typeof makeFixture>[0] = {},
    savedBasis = defaultTarget.basis,
  ) {
    const f = makeFixture({
      inputDigest: agentToolInputDigest,
      buildCard: vi.fn(() => ({ kind: "card", card }) as const),
      ...options,
    });
    const { run, signal, executionId, toolCallId, toolName, modelInput } =
      f.request;
    const argsDigest = agentToolInputDigest(toolName, modelInput)!;
    const ledgerEntry: AgentRunLedgerEntry = {
      executionId,
      toolCallId,
      name: toolName,
      canonicalArgs: modelInput,
      argsDigest,
      chatMessageId: "saved-message",
      mainOwnedProvenanceId: "",
      model: "saved-model",
      capabilityState: "awaiting_approval",
      executionState: "pending",
    };
    await f.port.appendToolCalls(run.runId, [ledgerEntry]);
    await run.transact((expectedVersion) =>
      f.port.openApproval({
        runId: run.runId,
        expectedVersion,
        interactionId: query.interactionId,
        executionId,
        toolCallId,
        toolName,
        argsDigest,
        request: "Saved card summary",
        targetBasis: savedBasis,
      }),
    );
    const interaction = (await f.port.getPendingApproval(run.runId))!;
    const workingTransact = run.transact;
    return {
      ...f,
      runVersion: f.runVersion,
      input: { ...query, interaction, ledgerEntry, run, signal },
      openApproval: vi.spyOn(f.port, "openApproval"),
      invalidate: vi.spyOn(f.port, "invalidateApproval"),
      update: vi.spyOn(f.port, "updateToolCall"),
      readPending: vi.spyOn(f.port, "getPendingApproval"),
      transact: vi.spyOn(run, "transact"),
      workingTransact,
    };
  }

  const title = { eventId: "event-1", path: "/title" };
  const note = { eventId: "event-1", path: "/note" };
  const preview = {
    status: "preview",
    classification: "needs-approval",
    approvalFields: [title],
    touchedFields: [title, note],
    eventVersion: 7,
    eventFingerprint: "event-fingerprint",
    eventTitle: "Event",
    plannedState: {
      fields: [
        { path: "/title", before: "Event", after: "Updated" },
        { path: "/note", before: "Note", after: null },
      ],
    },
  };
  const eventTarget = (eventPreview: unknown): AgentApprovalTarget => ({
    ...defaultTarget,
    cardFacts: { refLabels: new Map(), eventPreview },
  });
  const allowedTarget = eventTarget({
    ...preview,
    classification: "allow",
    approvalFields: [],
  });
  const updateCard = {
    ...card,
    fields: [
      {
        field: "title",
        before: { kind: "text", text: "Event" },
        after: { kind: "text", text: "Updated" },
      },
      { field: "note", before: { kind: "text", text: "Note" }, after: null },
    ],
  } satisfies AgentApprovalCard;

  describe.each(["update_event", "create_foreshadow"])(
    "受理からの許可期限 %s",
    (toolName) => {
      async function approve(
        decisionMs: number,
        ledgerMs: number,
        failure?: "abort" | "failed write",
      ) {
        let clock = 100_000;
        const f = makeFixture({
          toolName,
          now: () => clock,
          ...(toolName === "update_event"
            ? {
                target: eventTarget(preview),
                buildCard: () => ({ kind: "card", card: updateCard }) as const,
              }
            : {
                input: { title: "Clue" },
                target: {
                  summary: "Clue",
                  basis: null,
                  baseVersions: null,
                  expected: null,
                },
              }),
        });
        await f.appendToolCall();
        const completion = f.exchange.request(f.request);
        await f.pendingEntered;
        const decide = f.port.decideApproval.bind(f.port);
        vi.spyOn(f.port, "decideApproval").mockImplementation((input) => {
          clock += decisionMs;
          return decide(input);
        });
        const update = f.port.updateToolCall.bind(f.port);
        vi.spyOn(f.port, "updateToolCall").mockImplementation(
          async (id, key, patch) => {
            if (patch.capabilityState === "issued") {
              clock += ledgerMs;
              if (failure === "abort") f.signal.abort();
            }
            if (patch.executionState === "failed" && failure === "failed write")
              throw new Error("ledger unavailable");
            return update(id, key, patch);
          },
        );
        clock += 10_000;
        expect(
          f.exchange.resolve({
            ...query,
            interactionId: "interaction-1",
            decision: "approved",
          }),
        ).toBe("accepted");
        return { ...f, result: await completion };
      }

      it.each([
        [20_000, 15_000, 25_000],
        [20_000, 39_999, 1],
        [-1_000, 0, 60_000],
      ])(
        "承認に %i ms、台帳に %i ms で許可とタイマーは %i ms",
        async (decision, ledger, ttl) => {
          const f = await approve(decision, ledger);
          expect(f.result.kind).toBe("approved");
          expect(f.activationTtls).toHaveLength(1);
          expect(typeof f.activationTtls[0]).toBe("number");
          expect(f.activationTtls[0]).toBe(ttl);
          expect(f.timers[1]?.ms).toBe(ttl);
        },
      );

      it.each([60_000, 60_001])(
        "受理後 %i ms では許可を有効にせず実行失敗を記録する",
        async (elapsed) => {
          const f = await approve(20_000, elapsed - 20_000);
          expect(f.activationTtls).toEqual([]);
          expect(f.revoked).toHaveBeenCalledOnce();
          expect(f.timers).toHaveLength(1);
          expect(f.result).toEqual({ kind: "refused", reason: "port_failed" });
          expect(f.port.readInteraction("interaction-1")?.resolution).toBe(
            "approved",
          );
          expect(f.port.readToolCall("run-1", f.request)).toMatchObject({
            capabilityState: "issued",
            executionState: "failed",
          });
        },
      );

      it("受理後の中断では許可を有効にしない", async () => {
        const f = await approve(20_000, 15_000, "abort");
        expect(f.result).toEqual({ kind: "aborted" });
        expect(f.activationTtls).toEqual([]);
      });

      it("期限切れで実行失敗の追記ができなくても許可を有効にしない", async () => {
        const f = await approve(20_000, 40_000, "failed write");
        expect(f.result).toEqual({ kind: "refused", reason: "port_failed" });
        expect(f.activationTtls).toEqual([]);
        expect(f.revoked).toHaveBeenCalledOnce();
        expect(f.port.updateToolCall).toHaveBeenCalledWith(
          "run-1",
          expect.anything(),
          { executionState: "failed" },
        );
      });
    },
  );

  describe.each(["request", "reopen"])("出来事の承認 %s", (entry) => {
    async function open(
      target = eventTarget(preview),
      shown: AgentApprovalCard = updateCard,
    ) {
      const readTarget = vi.fn(() => target);
      const now = vi.fn(() => 1000);
      const policy = vi.fn(() => true);
      const options = {
        readTarget,
        now,
        isPolicyAllowed: policy,
        buildCard: () => ({ kind: "card", card: shown }) as const,
      };
      const saved = entry === "reopen" ? await savedApproval(options) : null;
      const f = saved ?? makeFixture(options);
      const decide = vi.spyOn(f.port, "decideApproval");
      const openApproval = vi.spyOn(f.port, "openApproval");
      const update = vi.spyOn(f.port, "updateToolCall");
      const answer = {
        ...query,
        interactionId: entry === "reopen" ? "saved" : "interaction-1",
        decision: "approved",
      } as const;
      let completion;
      if (saved) {
        const opened = await f.exchange.reopen(saved.input);
        if (opened.kind !== "opened") throw new Error("expected an open card");
        completion = opened.completion;
      } else {
        await f.appendToolCall();
        completion = f.exchange.request(f.request);
        await f.pendingEntered;
      }
      return {
        ...f,
        decide,
        readTarget,
        now,
        policy,
        openApproval,
        update,
        answer,
        completion,
      };
    }

    it("回答を受理した時計と表示した欄で一度だけ印を作る", async () => {
      const f = await open();
      const awaiting = f.exchange.getAwaiting(f.answer);
      expect(awaiting?.card).toEqual(updateCard);
      f.now.mockClear().mockReturnValue(2000);
      f.policy.mockImplementationOnce(() => {
        f.now.mockReturnValue(3000);
        return true;
      });
      expect(f.exchange.resolve(f.answer)).toBe("accepted");
      expect(f.now).toHaveBeenCalledOnce();
      expect(f.exchange.resolve(f.answer)).toBe("unknown");
      await expect(f.completion).resolves.toMatchObject({ kind: "approved" });
      expect(f.decide).toHaveBeenCalledWith(
        expect.objectContaining({ decision: "approved" }),
      );
      expect(f.activated).toHaveLength(1);
      const prepare = vi.mocked(f.dependencies.prepareCapability);
      expect(prepare).toHaveBeenCalledOnce();
      expect(prepare.mock.calls[0][2]).toStrictEqual({
        approvalId: f.answer.interactionId,
        operation: "event.update",
        projectId: f.request.projectId,
        eventId: "event-1",
        approvedPaths: [title],
        eventVersion: 7,
        eventFingerprint: preview.eventFingerprint,
        toolCallId: f.request.toolCallId,
        approvedAt: 2000,
      });
      expect(
        JSON.stringify([
          f.openApproval.mock.calls,
          f.openApproval.mock.settledResults,
          f.update.mock.calls,
          f.update.mock.settledResults,
          vi.mocked(f.dependencies.onPending).mock.calls,
          vi.mocked(f.dependencies.onPending).mock.results,
          f.answer,
          awaiting,
        ]),
      ).not.toContain(preview.eventFingerprint);
    });

    it.each([
      [
        "指紋の変更",
        eventTarget({ ...preview, eventFingerprint: "different" }),
      ],
      [
        "承認欄の追加",
        eventTarget({ ...preview, approvalFields: [title, note] }),
      ],
      [
        "触る欄の追加",
        eventTarget({
          ...preview,
          touchedFields: [title, note, { ...title, path: "/kind" }],
        }),
      ],
      ["カードの材料なし", defaultTarget],
      ["下見なし", { ...defaultTarget, cardFacts: { refLabels: new Map() } }],
      ["下見が null", eventTarget(null)],
      [
        "承認欄の表示なし",
        eventTarget(preview),
        { ...updateCard, fields: updateCard.fields.slice(1) },
      ],
      [
        "項目以外のカード",
        eventTarget(preview),
        { layout: "tree", toolName: "apply_ai_tree_plan", changes: [] },
      ],
    ] as const)("回答時に無効にする：%s", async (...[, current, shown]) => {
      const f = await open(eventTarget(preview), shown);
      f.readTarget.mockReturnValueOnce(current);
      expect(f.exchange.resolve(f.answer)).toBe("accepted");
      const result = await f.completion;
      expect(f.decide).not.toHaveBeenCalled();
      expect(result).toEqual({ kind: "superseded" });
      expect(f.port.readInteraction(f.answer.interactionId)?.status).toBe(
        "superseded",
      );
      expect(f.dependencies.prepareCapability).not.toHaveBeenCalled();
      expect(f.activated).toEqual([]);
    });

    it.each(["allow", "unknown"])(
      "表示時の分類だけが %s なら承認を記録せず無効にする",
      async (classification) => {
        const f = await open(eventTarget({ ...preview, classification }));
        f.readTarget.mockReturnValueOnce(eventTarget(preview));
        expect(f.exchange.resolve(f.answer)).toBe("accepted");
        await expect(f.completion).resolves.toEqual({ kind: "superseded" });
        expect(f.decide).not.toHaveBeenCalled();
        expect(f.dependencies.prepareCapability).not.toHaveBeenCalled();
      },
    );

    it("承認の要らない下見には印を付けない", async () => {
      const f = await open(allowedTarget);
      expect(f.exchange.resolve(f.answer)).toBe("accepted");
      await expect(f.completion).resolves.toMatchObject({ kind: "approved" });
      expect(f.dependencies.prepareCapability).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.anything(),
        null,
      );
    });

    it("読み直しの間に中断すると承認を記録しない", async () => {
      const f = await open();
      f.readTarget.mockImplementationOnce(() => {
        f.signal.abort();
        return eventTarget(preview);
      });
      expect(f.exchange.resolve(f.answer)).toBe("accepted");
      await expect(f.completion).resolves.toEqual({ kind: "aborted" });
      expect(f.decide).not.toHaveBeenCalled();
      expect(f.dependencies.prepareCapability).not.toHaveBeenCalled();
    });

    type ClockSteps = {
      readonly policyMs?: number;
      readonly targetMs?: number;
      readonly decisionMs?: number;
      readonly ledgerMs?: number;
      readonly abortOnFailedWrite?: boolean;
    };

    // 回答の後の各段（方針と対象の読み直し、承認の記録、台帳）で時計を進める。
    async function openWithClock(steps: ClockSteps) {
      const f = await open();
      let clock = 1_000;
      f.now.mockImplementation(() => clock);
      f.policy.mockImplementationOnce(() => {
        clock += steps.policyMs ?? 0;
        return true;
      });
      f.readTarget.mockImplementationOnce(() => {
        clock += steps.targetMs ?? 0;
        return eventTarget(preview);
      });
      f.decide.mockImplementationOnce((input) => {
        clock += steps.decisionMs ?? 0;
        return FakeAgentRunApprovalPort.prototype.decideApproval.call(
          f.port,
          input,
        );
      });
      f.update.mockImplementation(async (runId, key, patch) => {
        if (patch.capabilityState === "issued") clock += steps.ledgerMs ?? 0;
        if (patch.executionState === "failed" && steps.abortOnFailedWrite)
          f.signal.abort();
        return FakeAgentRunApprovalPort.prototype.updateToolCall.call(
          f.port,
          runId,
          key,
          patch,
        );
      });
      return {
        ...f,
        // 受理の後、結果を待つ前に gapMs だけ時計を進める。
        async accept(gapMs = 0) {
          expect(f.exchange.resolve(f.answer)).toBe("accepted");
          clock += gapMs;
          return f.completion;
        },
      };
    }

    it("回答の後の読み直し・承認・台帳の時間を差し引き、残りの 15,000 ms を有効化とタイマーに渡す", async () => {
      const f = await openWithClock({
        policyMs: 5_000,
        targetMs: 5_000,
        decisionMs: 20_000,
        ledgerMs: 15_000,
      });
      await expect(f.accept()).resolves.toMatchObject({ kind: "approved" });
      expect(f.activationTtls).toEqual([15_000]);
      expect(f.timers[1]?.ms).toBe(15_000);
    });

    it("回答の直後に時計が進んでも、残りは回答を受理した時刻から数える", async () => {
      const f = await openWithClock({
        policyMs: 5_000,
        decisionMs: 20_000,
        ledgerMs: 15_000,
      });
      await expect(f.accept(5_000)).resolves.toMatchObject({
        kind: "approved",
      });
      expect(f.activationTtls).toEqual([15_000]);
      expect(f.timers[1]?.ms).toBe(15_000);
    });

    it("読み直しだけで 59,999 ms なら、残りの 1 ms を有効化とタイマーに渡す", async () => {
      const f = await openWithClock({ policyMs: 30_000, targetMs: 29_999 });
      await expect(f.accept()).resolves.toMatchObject({ kind: "approved" });
      expect(f.activationTtls).toEqual([1]);
      expect(f.timers[1]?.ms).toBe(1);
    });

    it("読み直しだけで 60,000 ms 経つと許可を有効にせず実行失敗を記録する", async () => {
      const f = await openWithClock({ policyMs: 30_000, targetMs: 30_000 });
      await expect(f.accept()).resolves.toEqual({
        kind: "refused",
        reason: "port_failed",
      });
      expect(f.activationTtls).toEqual([]);
      expect(f.revoked).toHaveBeenCalledOnce();
      expect(f.timers).toHaveLength(1);
      expect(f.port.readToolCall("run-1", f.request)).toMatchObject({
        capabilityState: "issued",
        executionState: "failed",
      });
    });

    it("期限切れの実行失敗を記録している最中に中断すると aborted を返す", async () => {
      const f = await openWithClock({
        decisionMs: 20_000,
        ledgerMs: 40_000,
        abortOnFailedWrite: true,
      });
      await expect(f.accept()).resolves.toEqual({ kind: "aborted" });
      expect(f.activationTtls).toEqual([]);
      expect(f.revoked).toHaveBeenCalledOnce();
    });

    it("有効化が例外を出したら許可を取り消し、タイマーを作らない", async () => {
      const f = await openWithClock({});
      const revoke = vi.fn();
      f.dependencies.prepareCapability = vi.fn(() => ({
        grant: { capability: "cap-1", mainOwnedProvenanceId: "provenance-1" },
        activate() {
          throw new Error("activation failed");
        },
        revoke,
      }));
      await expect(f.accept()).resolves.toEqual({
        kind: "refused",
        reason: "port_failed",
      });
      expect(revoke).toHaveBeenCalledOnce();
      expect(f.timers).toHaveLength(1);
    });
  });

  it("ほかの道具とカードのない更新には印を付けない", async () => {
    for (const options of [
      {},
      {
        toolName: "update_codex_entry",
        input: { id: "entry", summary: "edit" },
        target: {
          ...defaultTarget,
          baseVersions: [{ id: "entry", version: 7 }],
        },
        buildCard: () =>
          ({
            kind: "card",
            card: { ...card, toolName: "update_codex_entry" },
          }) as const,
      },
    ]) {
      const f = makeFixture(options);
      await f.appendToolCall();
      const completion = f.exchange.request(f.request);
      await f.pendingEntered;
      expect(
        f.exchange.resolve({
          ...query,
          interactionId: "interaction-1",
          decision: "approved",
        }),
      ).toBe("accepted");
      await expect(completion).resolves.toMatchObject({ kind: "approved" });
      expect(f.dependencies.prepareCapability).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.anything(),
        null,
      );
    }
  });

  it.each(["approved", "rejected"] as const)(
    "starts without recorder work and decides %s with the two saved versions",
    async (decision) => {
      const basis = [
        ...defaultTarget.basis!,
        {
          sourceKind: "participant_set",
          sourceId: "event-1",
          contentHash: "test-hash",
        },
      ];
      const now = () => Date.parse("2026-12-08T01:00:00.000Z");
      const f = await savedApproval(
        { target: { ...allowedTarget, basis }, now },
        [...basis].reverse(),
      );
      const decide = vi.spyOn(f.port, "decideApproval");

      const opened = await f.exchange.reopen(f.input);
      expect(f.openApproval.mock.calls.length).toBe(0);
      expect(f.invalidate).not.toHaveBeenCalled();
      expect(f.update).not.toHaveBeenCalled();
      expect(f.readPending).not.toHaveBeenCalled();
      expect(f.transact).not.toHaveBeenCalled();
      expect(decide).not.toHaveBeenCalled();
      expect(f.dependencies.newId).not.toHaveBeenCalled();
      expect(f.dependencies.prepareCapability).not.toHaveBeenCalled();
      if (opened.kind !== "opened")
        throw new Error("saved approval did not open");
      expect(opened.expiresAt).toBe("2026-12-08T01:30:00.000Z");
      expect(f.exchange.getAwaiting(query)).toMatchObject({
        kind: "awaiting",
        chatMessageId: "saved-message",
        expiresAt: opened.expiresAt,
        card,
      });
      expect(f.dependencies.onPending).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...query, chatMessageId: "saved-message" }),
      );
      expect(f.runVersion).not.toBe(f.input.interaction.version);

      expect(f.exchange.resolve({ ...query, decision })).toBe("accepted");
      await expect(opened.completion).resolves.toMatchObject({
        kind: decision,
      });
      expect(decide).toHaveBeenCalledExactlyOnceWith({
        runId: f.input.run.runId,
        expectedVersion: f.runVersion,
        interactionId: query.interactionId,
        interactionVersion: f.input.interaction.version,
        decision,
      });
      expect(f.port.readInteraction(query.interactionId)).toMatchObject({
        status: "resolved",
        resolution: decision,
      });
      expect(f.timers[0]?.cancelled).toBe(true);
    },
  );

  it.each([false, true])(
    "invalidates a changed target without opening a card (port failure: %s)",
    async (portFails) => {
      const f = await savedApproval({
        target: { ...defaultTarget, basis: null },
      });
      if (portFails)
        f.invalidate.mockRejectedValueOnce(new Error("test failure"));
      await expect(f.exchange.reopen(f.input)).resolves.toEqual({
        kind: portFails ? "unavailable" : "superseded",
      });
      expect(f.invalidate).toHaveBeenCalledExactlyOnceWith({
        runId: f.input.run.runId,
        expectedVersion: f.runVersion,
        interactionId: query.interactionId,
        interactionVersion: f.input.interaction.version,
        outcome: "superseded",
      });
      expect(f.port.readInteraction(query.interactionId)?.status).toBe(
        portFails ? "pending" : "superseded",
      );
      if (portFails) expect(f.update).not.toHaveBeenCalled();
      else
        expect(f.update).toHaveBeenCalledExactlyOnceWith(
          f.input.run.runId,
          {
            executionId: f.input.ledgerEntry.executionId,
            toolCallId: f.input.ledgerEntry.toolCallId,
          },
          { executionState: "failed" },
        );
      expect(f.dependencies.buildCard).not.toHaveBeenCalled();
      expect(f.dependencies.onPending).not.toHaveBeenCalled();
      expect(f.timers).toEqual([]);
    },
  );

  it.each([
    ["target is missing", null, "unavailable"],
    [
      "target read throws",
      new Error("private basis and arguments"),
      "unavailable",
    ],
    [
      "summary is too large",
      { ...defaultTarget, summary: "あ".repeat(22_000) },
      "unavailable",
    ],
  ] as const)(
    "classifies %s without closing the Interaction",
    async (_label, target, kind) => {
      const readTarget = vi.fn(() => {
        if (target instanceof Error) throw target;
        return target;
      });
      const f = await savedApproval({ readTarget });
      await expect(f.exchange.reopen(f.input)).resolves.toEqual({ kind });
      expect(f.dependencies.buildCard).not.toHaveBeenCalled();
      expect(f.dependencies.onPending).not.toHaveBeenCalled();
      expect(f.transact).not.toHaveBeenCalled();
      expect(f.invalidate).not.toHaveBeenCalled();
      expect(f.timers).toEqual([]);
    },
  );

  it("keeps a saved participant approval unavailable on read failure and supersedes a hidden change", async () => {
    const participants = await participantApproval();
    const f = await savedApproval(
      participants.options,
      participants.target.basis,
    );
    participants.preview.mockRejectedValueOnce(
      new Error("preview unavailable"),
    );
    await expect(f.exchange.reopen(f.input)).resolves.toEqual({
      kind: "unavailable",
    });
    expect(f.port.readInteraction(query.interactionId)?.status).toBe("pending");
    expect(f.dependencies.onPending).not.toHaveBeenCalled();

    participants.hideParticipant();
    await expect(f.exchange.reopen(f.input)).resolves.toEqual({
      kind: "superseded",
    });
    expect(f.dependencies.onPending).not.toHaveBeenCalled();
  });

  it("checks policy first and skips all start work for an aborted signal", async () => {
    const f = await savedApproval({ isPolicyAllowed: vi.fn(() => false) });
    await expect(f.exchange.reopen(f.input)).resolves.toEqual({
      kind: "unavailable",
    });
    f.signal.abort();
    await expect(f.exchange.reopen(f.input)).resolves.toEqual({
      kind: "unavailable",
    });
    expect(f.dependencies.isPolicyAllowed).toHaveBeenCalledTimes(1);
    expect(f.dependencies.readTarget).not.toHaveBeenCalled();
    expect(f.dependencies.buildCard).not.toHaveBeenCalled();
    expect(f.dependencies.onPending).not.toHaveBeenCalled();
    expect(f.timers).toEqual([]);
  });

  it("checks the owner again before registering the rebuilt card", async () => {
    const isOwnerLive = vi.fn(() => true);
    const f = await savedApproval({
      isOwnerLive,
      buildCard: () => {
        isOwnerLive.mockReturnValue(false);
        return { kind: "card", card };
      },
    });
    await expect(f.exchange.reopen(f.input)).resolves.toEqual({
      kind: "unavailable",
    });
    expect(f.dependencies.onPending).not.toHaveBeenCalled();
    expect(f.exchange.getAwaiting(query)).toBeNull();
    expect(f.timers).toEqual([]);
  });

  it("keeps the first wait when the same Interaction is reopened concurrently and again", async () => {
    const f = await savedApproval();
    const [first, duplicate] = await Promise.all([
      f.exchange.reopen(f.input),
      f.exchange.reopen(f.input),
    ]);
    if (first.kind !== "opened") throw new Error("saved approval did not open");
    expect(duplicate).toEqual({ kind: "unavailable" });
    await expect(f.exchange.reopen(f.input)).resolves.toEqual({
      kind: "unavailable",
    });
    expect(f.timers).toHaveLength(1);
    expect(f.timers[0]?.cancelled).toBe(false);
    expect(f.exchange.getAwaiting(query)?.expiresAt).toBe(first.expiresAt);
    expect(f.dependencies.onPending).toHaveBeenCalledTimes(1);
    f.signal.abort();
    await expect(first.completion).resolves.toEqual({ kind: "aborted" });
    expect(f.exchange.getAwaiting(query)).toBeNull();
    expect(f.timers[0]?.cancelled).toBe(true);
    expect(f.transact).not.toHaveBeenCalled();
  });

  it("interrupts the Run once after the new 30-minute wait and keeps the Interaction pending", async () => {
    const f = await savedApproval();
    const interrupt = vi.spyOn(f.port, "interruptForApprovalTimeout");
    const opened = await f.exchange.reopen(f.input);
    if (opened.kind !== "opened")
      throw new Error("saved approval did not open");
    expect(f.timers[0]?.ms).toBe(30 * 60 * 1000);
    f.fireTimer();
    await expect(opened.completion).resolves.toEqual({ kind: "timeout" });
    expect(interrupt).toHaveBeenCalledExactlyOnceWith({
      runId: f.input.run.runId,
      expectedVersion: f.runVersion,
    });
    expect(f.port.readRun(f.input.run.runId).status).toBe("interrupted");
    expect(f.port.readInteraction(query.interactionId)?.status).toBe("pending");
    expect(f.invalidate).not.toHaveBeenCalled();
    expect(f.timers[0]?.cancelled).toBe(true);
  });

  it("cannot grant approval with a replacement handle after the original handle becomes stale", async () => {
    const f = await savedApproval({ target: allowedTarget });
    const replacementUsed = vi.fn();
    const replacement: AgentApprovalRunHandle = {
      runId: f.input.run.runId,
      transact(op) {
        replacementUsed();
        return f.workingTransact(op);
      },
    };
    const opened = await f.exchange.reopen(f.input);
    if (opened.kind !== "opened")
      throw new Error("saved approval did not open");
    f.input.run = replacement;
    f.transact.mockRejectedValueOnce(new Error("stale claim"));
    const decide = vi.spyOn(f.port, "decideApproval");

    expect(f.exchange.resolve({ ...query, decision: "approved" })).toBe(
      "accepted",
    );
    await expect(opened.completion).resolves.toEqual({
      kind: "refused",
      reason: "port_failed",
    });
    expect(f.transact).toHaveBeenCalledTimes(1);
    expect(replacementUsed).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    expect(f.dependencies.prepareCapability).not.toHaveBeenCalled();
    expect(f.activated).toEqual([]);
    expect(f.port.readInteraction(query.interactionId)?.status).toBe("pending");
  });

  it("invalidates a reopened approval if its target changes before the answer", async () => {
    const readTarget = vi.fn(() => defaultTarget);
    const f = await savedApproval({ readTarget });
    const opened = await f.exchange.reopen(f.input);
    if (opened.kind !== "opened")
      throw new Error("saved approval did not open");
    readTarget.mockReturnValue({ ...defaultTarget, basis: null });

    expect(f.exchange.resolve({ ...query, decision: "approved" })).toBe(
      "accepted",
    );
    await expect(opened.completion).resolves.toEqual({ kind: "superseded" });
    expect(f.port.readInteraction(query.interactionId)?.status).toBe(
      "superseded",
    );
    expect(f.dependencies.prepareCapability).not.toHaveBeenCalled();
  });

  it.each(["card", "oversized card", "timer", "notification"] as const)(
    "rolls back local registration after %s failure and lets the same Interaction reopen",
    async (failure) => {
      const fail = () => {
        throw new Error("private basis and arguments");
      };
      const buildCard = vi.fn(
        (): AgentApprovalCardResult => ({
          kind: "card",
          card,
        }),
      );
      const setTimer = vi.fn(() => vi.fn());
      const onPending = vi.fn();
      if (failure === "card") buildCard.mockImplementationOnce(fail);
      if (failure === "oversized card")
        buildCard.mockReturnValueOnce({
          kind: "refused",
          reason: "request_too_large",
        });
      if (failure === "timer") setTimer.mockImplementationOnce(fail);
      if (failure === "notification") onPending.mockImplementationOnce(fail);
      const f = await savedApproval(
        {
          buildCard,
          setTimer,
          onPending,
          target: { ...defaultTarget, basis: null },
        },
        null,
      );

      await expect(f.exchange.reopen(f.input)).resolves.toEqual({
        kind: "unavailable",
      });
      expect(f.exchange.getAwaiting(query)).toBeNull();
      expect(f.exchange.resolve({ ...query, decision: "approved" })).toBe(
        "unknown",
      );
      if (failure === "notification")
        expect(setTimer.mock.results[0]?.value).toHaveBeenCalledOnce();
      expect(f.transact).not.toHaveBeenCalled();
      expect(f.invalidate).not.toHaveBeenCalled();
      expect(f.port.readInteraction(query.interactionId)?.status).toBe(
        "pending",
      );

      const retried = await f.exchange.reopen(f.input);
      if (retried.kind !== "opened")
        throw new Error("saved approval did not reopen");
      f.signal.abort();
      await expect(retried.completion).resolves.toEqual({ kind: "aborted" });
    },
  );
});

describe("agent approval exchange", () => {
  describe("awaiting cards", () => {
    const owner = { senderId: 11, projectId: "project-1" };
    const byInteraction = { ...owner, interactionId: "interaction-1" };
    const byCall = {
      ...owner,
      executionId: "execution-1",
      toolCallId: "call-1",
    };
    const label = "Hidden Codex name";
    const card = {
      layout: "fields",
      toolName: "update_event",
      target: { id: "event-1", label },
      fields: [],
    } satisfies AgentApprovalCard;

    it("keeps opening and notifying without a card builder", async () => {
      const f = makeFixture();
      await f.appendToolCall();
      const completion = f.exchange.request(f.request);
      await f.pendingEntered;

      expect(f.port.readInteraction("interaction-1")?.status).toBe("pending");
      expect(f.exchange.getAwaiting(byInteraction)).toBeNull();
      expect(f.exchange.getAwaiting(byCall)).toBeNull();
      f.signal.abort();
      await expect(completion).resolves.toEqual({ kind: "aborted" });
    });

    it("reads a frozen card from both keys and keeps its labels within the owning wait", async () => {
      const refLabels = new Map([["event-1", label]]);
      const target = { ...defaultTarget, cardFacts: { refLabels } };
      const sourceCard = { ...card, target: { ...card.target } };
      const buildCard = vi.fn(
        (
          _toolName: string,
          _input: Record<string, unknown>,
          facts: AgentApprovalCardFacts,
        ) => {
          sourceCard.target.label = facts.refLabels.get("event-1") ?? "";
          return { kind: "card", card: sourceCard } as const;
        },
      );
      const now = vi.fn(() => Date.parse("2026-12-07T00:00:00.000Z"));
      const f = makeFixture({ buildCard, now, target });
      await f.appendToolCall();
      const openApproval = vi.spyOn(f.port, "openApproval");
      const request = { ...f.request };
      const completion = f.exchange.request(request);
      request.senderId = 12;
      request.projectId = "other";
      request.executionId = "other-execution";
      request.chatMessageId = "other-message";
      await f.pendingEntered;

      expect(buildCard).toHaveBeenCalledExactlyOnceWith(
        f.request.toolName,
        f.request.modelInput,
        target.cardFacts,
      );
      expect(buildCard.mock.calls[0]?.[2].refLabels).toBe(refLabels);
      expect(now).toHaveBeenCalledAfter(openApproval);
      const awaiting = f.exchange.getAwaiting(byInteraction);
      expect(awaiting).toEqual({
        kind: "awaiting",
        interactionId: byInteraction.interactionId,
        executionId: byCall.executionId,
        chatMessageId: f.request.chatMessageId,
        toolCallId: byCall.toolCallId,
        expiresAt: "2026-12-07T00:30:00.000Z",
        card,
      });
      expect(f.exchange.getAwaiting(byCall)).toEqual(awaiting);
      expect(awaiting?.card).not.toBe(sourceCard);
      expect(Object.isFrozen(awaiting?.card)).toBe(true);
      if (awaiting?.card.layout !== "fields")
        throw new Error("missing fields card");
      expect(Object.isFrozen(awaiting.card.target)).toBe(true);

      for (const query of [byInteraction, byCall]) {
        expect(f.exchange.getAwaiting({ ...query, senderId: 12 })).toBeNull();
        expect(
          f.exchange.getAwaiting({ ...query, projectId: "other" }),
        ).toBeNull();
        expect(
          f.exchange.getAwaiting({
            ...query,
            senderId: 12,
            projectId: "other",
          }),
        ).toBeNull();
      }
      expect(
        f.exchange.getAwaiting({ ...byInteraction, interactionId: "other" }),
      ).toBeNull();
      expect(
        f.exchange.getAwaiting({ ...byCall, executionId: "other" }),
      ).toBeNull();
      expect(
        f.exchange.getAwaiting({ ...byCall, toolCallId: "other" }),
      ).toBeNull();

      expect(f.pendingInfo?.summary).toBe(defaultTarget.summary);
      expect(JSON.stringify(f.pendingInfo)).not.toContain(label);
      expect(openApproval.mock.calls[0]?.[0].request).toBe(
        defaultTarget.summary,
      );
      expect(JSON.stringify(openApproval.mock.calls)).not.toContain(label);

      refLabels.set("event-1", "Changed label");
      sourceCard.target.label = refLabels.get("event-1")!;
      expect(f.exchange.getAwaiting(byCall)?.card).toEqual(card);
      f.signal.abort();
      await expect(completion).resolves.toEqual({ kind: "aborted" });
    });

    it("stops returning the card at the expiry even if the timer has not fired", async () => {
      let clock = Date.parse("2026-12-07T00:00:00.000Z");
      const f = makeFixture({
        buildCard: () => ({ kind: "card", card }) as const,
        now: () => clock,
      });
      await f.appendToolCall();
      const completion = f.exchange.request(f.request);
      await f.pendingEntered;

      clock += 30 * 60 * 1000 - 1;
      expect(f.exchange.getAwaiting(byCall)?.card).toEqual(card);
      clock += 1;
      expect(f.exchange.getAwaiting(byCall)).toBeNull();
      expect(f.exchange.getAwaiting(byInteraction)).toBeNull();
      f.signal.abort();
      await expect(completion).resolves.toEqual({ kind: "aborted" });
    });

    it.each([true, false])(
      "does not accept an answer after the expiry even if the timer has not fired (card: %s)",
      async (withCard) => {
        let clock = Date.parse("2026-12-07T00:00:00.000Z");
        const f = makeFixture({
          buildCard: withCard
            ? () => ({ kind: "card", card }) as const
            : undefined,
          now: () => clock,
        });
        await f.appendToolCall();
        const completion = f.exchange.request(f.request);
        await f.pendingEntered;

        clock += 30 * 60 * 1000;
        expect(
          f.exchange.resolve({
            interactionId: byInteraction.interactionId,
            senderId: owner.senderId,
            projectId: owner.projectId,
            decision: "approved",
          }),
        ).toBe("unknown");
        await expect(completion).resolves.toEqual({ kind: "timeout" });
        expect(f.exchange.getAwaiting(byInteraction)).toBeNull();
      },
    );

    it.each(["input_unsupported", "request_too_large", "throw"] as const)(
      "refuses a builder result of %s before calling the port",
      async (failure) => {
        const f = makeFixture({
          buildCard: () => {
            if (failure === "throw") throw new Error(label);
            return { kind: "refused", reason: failure };
          },
        });
        await f.appendToolCall();
        const openApproval = vi.spyOn(f.port, "openApproval");
        const updateToolCall = vi.spyOn(f.port, "updateToolCall");
        await expect(f.exchange.request(f.request)).resolves.toEqual({
          kind: "refused",
          reason: failure === "throw" ? "input_unsupported" : failure,
        });
        expect(openApproval).not.toHaveBeenCalled();
        expect(updateToolCall).not.toHaveBeenCalled();
        expect(f.dependencies.onPending).not.toHaveBeenCalled();
        expect(f.exchange.getAwaiting(byCall)).toBeNull();
      },
    );

    it.each(["rejected", "timeout", "aborted"] as const)(
      "clears the card as soon as the wait settles with %s",
      async (kind) => {
        const buildCard = vi.fn(() => ({ kind: "card", card }) as const);
        const f = makeFixture({ buildCard });
        await f.appendToolCall();
        const completion = f.exchange.request(f.request);
        await f.pendingEntered;

        expect(buildCard).toHaveBeenCalledWith(
          f.request.toolName,
          f.request.modelInput,
          {
            refLabels: new Map(),
          },
        );
        expect(f.exchange.getAwaiting(byInteraction)?.card).toEqual(card);
        if (kind === "rejected") {
          expect(
            f.exchange.resolve({ ...byInteraction, decision: "rejected" }),
          ).toBe("accepted");
        } else if (kind === "timeout") {
          f.fireTimer();
        } else {
          f.signal.abort();
        }
        expect(f.exchange.getAwaiting(byInteraction)).toBeNull();
        expect(f.exchange.getAwaiting(byCall)).toBeNull();
        await expect(completion).resolves.toEqual({ kind });
      },
    );

    it("refuses an ambiguous call lookup while each interaction remains readable", async () => {
      const f = makeFixture({ buildCard: () => ({ kind: "card", card }) });
      vi.spyOn(f.dependencies, "newId")
        .mockReturnValueOnce("interaction-1")
        .mockReturnValueOnce("interaction-2");
      await f.appendToolCall();
      const first = f.exchange.request(f.request);
      await f.pendingEntered;
      const runId = "run-2";
      f.port.createRunningRun(runId);
      await f.appendToolCall(runId);
      const second = f.exchange.request({
        ...f.request,
        run: { runId, transact: (op) => op(f.port.readRun(runId).version) },
      });
      const secondInteraction = {
        ...byInteraction,
        interactionId: "interaction-2",
      };
      await vi.waitFor(() =>
        expect(f.exchange.getAwaiting(secondInteraction)?.card).toEqual(card),
      );
      expect(f.exchange.getAwaiting(byInteraction)?.card).toEqual(card);
      expect(f.exchange.getAwaiting(byCall)).toBeNull();
      f.signal.abort();
      await expect(Promise.all([first, second])).resolves.toEqual([
        { kind: "aborted" },
        { kind: "aborted" },
      ]);
    });

    it("builds a scene link card with the real dispatcher", async () => {
      const f = makeFixture({
        toolName: "stamp_scene_event",
        input: { sceneId: "scene-1", eventId: "event-1" },
        target: {
          ...defaultTarget,
          baseVersions: null,
          expected: {
            kind: "scene_event_link",
            linkIncarnation: null,
            eventVersion: 7,
          },
          cardFacts: {
            refLabels: new Map([["scene-1", "Scene title"]]),
            linkedBefore: false,
          },
        },
        buildCard: buildAgentApprovalCard,
      });
      await f.appendToolCall();
      const completion = f.exchange.request(f.request);
      await f.pendingEntered;
      expect(f.exchange.getAwaiting(byInteraction)?.card).toEqual({
        layout: "scene_link",
        toolName: "stamp_scene_event",
        scene: { id: "scene-1", label: "Scene title" },
        event: { id: "event-1", label: null },
        linkedBefore: false,
      });
      f.signal.abort();
      await expect(completion).resolves.toEqual({ kind: "aborted" });
    });
  });

  it("opens a pending interaction without activating a capability, then activates after approval", async () => {
    const f = makeFixture({ now: () => 1000 });
    await f.appendToolCall();
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;

    expect(
      f.port.readToolCall("run-1", {
        executionId: "execution-1",
        toolCallId: "call-1",
      }),
    ).toMatchObject({
      capabilityState: "awaiting_approval",
      executionState: "pending",
    });
    expect(f.activated).toEqual([]);
    expect(
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      }),
    ).toBe("accepted");
    await expect(completion).resolves.toMatchObject({
      kind: "approved",
      grant: { capability: "cap-1" },
      interactionId: "interaction-1",
    });
    expect(f.activated).toHaveLength(1);
    expect(
      f.port.readToolCall("run-1", {
        executionId: "execution-1",
        toolCallId: "call-1",
      }),
    ).toMatchObject({
      capabilityState: "issued",
      mainOwnedProvenanceId: "provenance-1",
    });
    expect(f.timers[0]?.cancelled).toBe(true);
    expect(f.timers[1]?.ms).toBe(AGENT_APPROVAL_CAPABILITY_TTL_MS);
    expect(AGENT_APPROVAL_CAPABILITY_TTL_MS).toBe(60_000);
    f.signal.abort();
    expect(f.activated).toEqual([]);
    expect(f.timers[1]?.cancelled).toBe(true);
  });

  it("detaches the post-approval monitor on execution or capability expiry", async () => {
    const completed = makeFixture();
    await completed.appendToolCall();
    const completion = completed.exchange.request(completed.request);
    await completed.pendingEntered;
    completed.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(completion).resolves.toMatchObject({ kind: "approved" });
    await completed.exchange.recordExecution(
      "run-1",
      "execution-1",
      "call-1",
      "committed",
    );
    expect(
      completed.port.readToolCall("run-1", {
        executionId: "execution-1",
        toolCallId: "call-1",
      }),
    ).toMatchObject({
      capabilityState: "consumed",
      executionState: "committed",
    });
    expect(completed.timers[1]?.cancelled).toBe(true);
    completed.signal.abort();
    expect(completed.activated).toHaveLength(1);

    const failed = makeFixture();
    await failed.appendToolCall();
    const failedCompletion = failed.exchange.request(failed.request);
    await failed.pendingEntered;
    failed.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(failedCompletion).resolves.toMatchObject({ kind: "approved" });
    await failed.exchange.recordExecution(
      "run-1",
      "execution-1",
      "call-1",
      "failed",
    );
    expect(
      failed.port.readToolCall("run-1", {
        executionId: "execution-1",
        toolCallId: "call-1",
      }),
    ).toMatchObject({
      capabilityState: "consumed",
      executionState: "failed",
    });
    expect(failed.activated).toEqual([]);

    const expired = makeFixture({ now: () => 1000 });
    await expired.appendToolCall();
    const expiredCompletion = expired.exchange.request(expired.request);
    await expired.pendingEntered;
    expired.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(expiredCompletion).resolves.toMatchObject({
      kind: "approved",
    });
    expect(expired.timers[1]?.ms).toBe(60_000);
    expired.timers[1]?.callback();
    expect(expired.activated).toEqual([]);
    expect(expired.timers[1]?.cancelled).toBe(true);
  });

  it("records a failed execution only against its execution-scoped capability", async () => {
    const capabilityStates = new Map<string, { active: boolean }>();
    const first = makeFixture({
      prepareCapability: (request) => {
        const state = { active: false };
        capabilityStates.set(request.executionId, state);
        const grant = {
          capability: request.executionId,
          mainOwnedProvenanceId: `provenance-${request.executionId}`,
        };
        return {
          grant,
          activate: () => {
            state.active = true;
          },
          revoke: () => {
            state.active = false;
          },
        };
      },
    });
    await first.appendToolCall();
    const firstCompletion = first.exchange.request(first.request);
    await first.pendingEntered;
    first.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(firstCompletion).resolves.toMatchObject({ kind: "approved" });

    const secondEntry = {
      toolCallId: "call-1",
      name: first.request.toolName,
      canonicalArgs: first.request.modelInput,
      argsDigest: "digest-1",
      executionId: "execution-2",
      chatMessageId: "message-2",
      mainOwnedProvenanceId: "",
      model: first.request.model ?? "",
      capabilityState: "not_issued" as const,
      executionState: "pending" as const,
    };
    await first.port.appendToolCalls("run-1", [secondEntry]);
    const secondPending = deferred<void>();
    const secondExchange = createAgentApprovalExchange({
      ...first.dependencies,
      onPending: () => secondPending.resolve(),
      newId: () => "interaction-2",
    });
    const secondRequest = {
      ...first.request,
      executionId: "execution-2",
      chatMessageId: "message-2",
      run: {
        runId: "run-1",
        transact: <T>(op: (version: number) => Promise<T>) =>
          op(first.port.readRun("run-1").version),
      },
    };
    const secondCompletion = secondExchange.request(secondRequest);
    await secondPending.promise;
    secondExchange.resolve({
      interactionId: "interaction-2",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(secondCompletion).resolves.toMatchObject({ kind: "approved" });
    expect(capabilityStates.get("execution-1")?.active).toBe(true);
    expect(capabilityStates.get("execution-2")?.active).toBe(true);

    await first.exchange.recordExecution(
      "run-1",
      "execution-1",
      "call-1",
      "failed",
    );

    expect(capabilityStates.get("execution-1")?.active).toBe(false);
    expect(capabilityStates.get("execution-2")?.active).toBe(true);
    expect(
      first.port.readToolCall("run-1", {
        executionId: "execution-1",
        toolCallId: "call-1",
      }),
    ).toMatchObject({ capabilityState: "consumed", executionState: "failed" });
    expect(
      first.port.readToolCall("run-1", {
        executionId: "execution-2",
        toolCallId: "call-1",
      }),
    ).toMatchObject({ capabilityState: "issued", executionState: "pending" });
  });

  it("rejects duplicate requests and a second answer", async () => {
    const f = makeFixture();
    await f.appendToolCall();
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;

    await expect(f.exchange.request(f.request)).resolves.toEqual({
      kind: "refused",
      reason: "duplicate",
    });
    expect(
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "rejected",
      }),
    ).toBe("accepted");
    expect(
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      }),
    ).toBe("unknown");
    await expect(completion).resolves.toEqual({ kind: "rejected" });
    expect(f.dependencies.prepareCapability).not.toHaveBeenCalled();
    expect(f.activated).toEqual([]);
    expect(
      f.port.readToolCall("run-1", {
        executionId: "execution-1",
        toolCallId: "call-1",
      }),
    ).toMatchObject({
      capabilityState: "awaiting_approval",
      executionState: "failed",
    });
  });

  it("keeps waiting after sender or project mismatches", async () => {
    const f = makeFixture();
    await f.appendToolCall();
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;

    expect(
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 12,
        projectId: "project-1",
        decision: "approved",
      }),
    ).toBe("mismatch");
    expect(
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-2",
        decision: "approved",
      }),
    ).toBe("mismatch");
    expect(
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "invalid" as never,
      }),
    ).toBe("unknown");
    expect(
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      }),
    ).toBe("accepted");
    await expect(completion).resolves.toMatchObject({ kind: "approved" });
  });

  it("refuses unprotected, policy-off, unsupported, and already-aborted requests before opening", async () => {
    const unprotected = makeFixture({ toolName: "propose_scene_body" });
    await expect(
      unprotected.exchange.request(unprotected.request),
    ).resolves.toEqual({ kind: "refused", reason: "not_protected" });

    const policyOff = makeFixture({ isPolicyAllowed: vi.fn(() => false) });
    await policyOff.appendToolCall();
    const policyOpen = vi.spyOn(policyOff.port, "openApproval");
    await expect(
      policyOff.exchange.request(policyOff.request),
    ).resolves.toEqual({
      kind: "refused",
      reason: "policy",
    });
    expect(policyOpen).not.toHaveBeenCalled();

    const unsupported = makeFixture({ inputDigest: vi.fn(() => null) });
    await unsupported.appendToolCall();
    const unsupportedOpen = vi.spyOn(unsupported.port, "openApproval");
    await expect(
      unsupported.exchange.request(unsupported.request),
    ).resolves.toEqual({ kind: "refused", reason: "input_unsupported" });
    expect(unsupportedOpen).not.toHaveBeenCalled();

    const aborted = makeFixture();
    aborted.signal.abort();
    await expect(aborted.exchange.request(aborted.request)).resolves.toEqual({
      kind: "aborted",
    });

    const missingObserved = makeFixture();
    await missingObserved.appendToolCall();
    const missingObservedOpen = vi.spyOn(missingObserved.port, "openApproval");
    const requestWithoutObserved = { ...missingObserved.request };
    Reflect.deleteProperty(requestWithoutObserved, "observed");
    await expect(
      missingObserved.exchange.request(requestWithoutObserved),
    ).resolves.toEqual({ kind: "refused", reason: "input_unsupported" });
    expect(missingObservedOpen).not.toHaveBeenCalled();
  });

  it.each(["basis", "baseVersions", "expected"] as const)(
    "refuses when the observed target %s changes before opening",
    async (changed) => {
      const freshTarget: AgentApprovalTarget = {
        ...defaultTarget,
        ...(changed === "basis"
          ? {
              basis: [
                { sourceKind: "event", sourceId: "event-1", version: "v2" },
              ],
            }
          : changed === "baseVersions"
            ? { baseVersions: [{ id: "event-1", version: 8 }] }
            : {
                expected: {
                  kind: "event_relation",
                  related: true,
                  causeVersion: 1,
                  effectVersion: 1,
                },
              }),
      };
      const f = makeFixture({
        observed: defaultTarget,
        readTarget: vi.fn(() => freshTarget),
      });
      await f.appendToolCall();
      const openApproval = vi.spyOn(f.port, "openApproval");
      await expect(f.exchange.request(f.request)).resolves.toEqual({
        kind: "refused",
        reason: "target_changed",
      });
      expect(openApproval).not.toHaveBeenCalled();
      expect(f.dependencies.onPending).not.toHaveBeenCalled();
    },
  );

  it("opens for a scene link whose incarnation is the pre-schema-16 empty string", async () => {
    const target: AgentApprovalTarget = {
      summary: "Unlink scene s1 from event e1",
      basis: [
        { sourceKind: "scene_event_link", sourceId: "s1:e1", contentHash: "h" },
      ],
      baseVersions: null,
      expected: {
        kind: "scene_event_link",
        linkIncarnation: "",
        eventVersion: 3,
      },
    };
    const f = makeFixture({
      toolName: "unstamp_scene_event",
      input: { sceneId: "s1", eventId: "e1" },
      target,
    });
    await f.appendToolCall();
    const openApproval = vi.spyOn(f.port, "openApproval");
    void f.exchange.request(f.request);
    await vi.waitFor(() => expect(openApproval).toHaveBeenCalledTimes(1));
  });

  describe("delete_event expected children", () => {
    const expected: AgentEventDeleteExpected = {
      kind: "delete_event",
      participants: [
        { codexEntryId: "c1", role: null },
        { codexEntryId: "c2", role: "" },
      ],
      sceneLinks: [
        { sceneId: "s1", linkIncarnation: "" },
        { sceneId: "s2", linkIncarnation: "current" },
      ],
      effectEventIds: ["e1", "e2"],
      causeEventIds: ["e2", "e3"],
    };
    const target = {
      ...defaultTarget,
      summary: "Delete event event-1",
      expected,
    };
    const deleteEvent = {
      toolName: "delete_event",
      input: { eventId: "event-1" },
    };
    const approve = (f: ReturnType<typeof makeFixture>) =>
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      });

    it("approves an event observed to have no children", async () => {
      const empty: AgentEventDeleteExpected = {
        kind: "delete_event",
        participants: [],
        sceneLinks: [],
        effectEventIds: [],
        causeEventIds: [],
      };
      const f = makeFixture({
        ...deleteEvent,
        target: { ...target, expected: empty },
      });
      await f.appendToolCall();
      const completion = f.exchange.request(f.request);
      await f.pendingEntered;
      approve(f);
      await expect(completion).resolves.toMatchObject({ kind: "approved" });
      expect(f.dependencies.prepareCapability).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ expected: empty }),
        null,
      );
    });

    it("compares all four sets independent of row and field order, retaining the same values for Native", async () => {
      const reordered = {
        ...expected,
        participants: [...expected.participants]
          .reverse()
          .map(({ codexEntryId, role }) => ({ role, codexEntryId })),
        sceneLinks: [...expected.sceneLinks].reverse(),
        effectEventIds: [...expected.effectEventIds].reverse(),
        causeEventIds: [...expected.causeEventIds].reverse(),
      };
      const f = makeFixture({
        ...deleteEvent,
        target,
        readTarget: vi
          .fn()
          .mockReturnValueOnce({ ...target, expected: reordered })
          .mockReturnValueOnce(target),
      });
      await f.appendToolCall();
      const completion = f.exchange.request(f.request);
      await f.pendingEntered;
      approve(f);
      await expect(completion).resolves.toMatchObject({ kind: "approved" });
      expect(f.dependencies.prepareCapability).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ expected }),
        null,
      );
    });

    it.each([
      [
        "role",
        {
          participants: [
            { codexEntryId: "c1", role: "" },
            expected.participants[1]!,
          ],
        },
      ],
      [
        "participant membership",
        { participants: expected.participants.slice(1) },
      ],
      [
        "link incarnation",
        {
          sceneLinks: [
            { sceneId: "s1", linkIncarnation: "new" },
            expected.sceneLinks[1]!,
          ],
        },
      ],
      ["scene membership", { sceneLinks: [] }],
      ["effects", { effectEventIds: ["e2"] }],
      ["causes", { causeEventIds: ["e1", "e3"] }],
      [
        "direction",
        {
          effectEventIds: expected.causeEventIds,
          causeEventIds: expected.effectEventIds,
        },
      ],
    ] as const)(
      "rejects a change in %s before opening and before issuing",
      async (_label, change) => {
        const changed = { ...target, expected: { ...expected, ...change } };
        const early = makeFixture({
          ...deleteEvent,
          target,
          readTarget: () => changed,
        });
        await early.appendToolCall();
        await expect(early.exchange.request(early.request)).resolves.toEqual({
          kind: "refused",
          reason: "target_changed",
        });
        expect(early.dependencies.onPending).not.toHaveBeenCalled();
        const late = makeFixture({
          ...deleteEvent,
          target,
          readTarget: vi
            .fn()
            .mockReturnValueOnce(target)
            .mockReturnValueOnce(changed),
        });
        await late.appendToolCall();
        const completion = late.exchange.request(late.request);
        await late.pendingEntered;
        approve(late);
        await expect(completion).resolves.toEqual({ kind: "superseded" });
        expect(late.dependencies.prepareCapability).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["missing role", { participants: [{ codexEntryId: "a" }] }],
      [
        "missing incarnation",
        { sceneLinks: [{ sceneId: "s", linkIncarnation: null }] },
      ],
      ["unknown field", { other: [] }],
      [
        "unknown link field",
        { sceneLinks: [{ sceneId: "s", linkIncarnation: "", extra: "" }] },
      ],
      ["missing set", { causeEventIds: undefined }],
      [
        "duplicate participant",
        {
          participants: [
            { codexEntryId: "c", role: null },
            { codexEntryId: "c", role: "x" },
          ],
        },
      ],
      [
        "duplicate scene",
        {
          sceneLinks: [
            { sceneId: "s", linkIncarnation: "" },
            { sceneId: "s", linkIncarnation: "x" },
          ],
        },
      ],
      ["duplicate effect", { effectEventIds: ["e", "e"] }],
      ["duplicate cause", { causeEventIds: ["e", "e"] }],
    ] as const)(
      "refuses an incomplete child observation (%s)",
      async (_label, fields) => {
        const malformed = {
          ...expected,
          ...fields,
        } as unknown as AgentEventDeleteExpected;
        const f = makeFixture({
          ...deleteEvent,
          target: { ...target, expected: malformed },
        });
        await f.appendToolCall();
        await expect(f.exchange.request(f.request)).resolves.toMatchObject({
          kind: "refused",
        });
        expect(f.dependencies.onPending).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["delete_event", null],
      [
        "delete_event",
        {
          kind: "event_relation",
          causeVersion: 7,
          effectVersion: 7,
          related: true,
        },
      ],
      ["update_event", expected],
      ["stamp_scene_event", expected],
      ["add_event_relation", expected],
    ] as const)(
      "requires the expected kind specific to %s",
      async (toolName, wrongExpected) => {
        const f = makeFixture({
          toolName,
          target: { ...target, expected: wrongExpected },
        });
        await f.appendToolCall();
        await expect(f.exchange.request(f.request)).resolves.toEqual({
          kind: "refused",
          reason: "version_missing",
        });
        expect(f.dependencies.onPending).not.toHaveBeenCalled();
      },
    );
  });

  it("refuses a stale model baseVersion and tools without a versioned target", async () => {
    const target: AgentApprovalTarget = {
      summary: "Update foreshadow f1",
      basis: [{ sourceKind: "foreshadow", sourceId: "f1", version: "v3" }],
      baseVersions: [{ id: "f1", version: 3 }],
      expected: null,
    };
    const stale = makeFixture({
      toolName: "update_foreshadow",
      input: { id: "f1", baseVersion: 2, title: "Updated" },
      target,
    });
    await stale.appendToolCall();
    const staleOpen = vi.spyOn(stale.port, "openApproval");
    await expect(stale.exchange.request(stale.request)).resolves.toEqual({
      kind: "refused",
      reason: "model_version_mismatch",
    });
    expect(staleOpen).not.toHaveBeenCalled();

    const missing = makeFixture({
      toolName: "update_foreshadow",
      input: { id: "f1", baseVersion: 3, title: "Updated" },
      target: { ...target, baseVersions: null },
    });
    await missing.appendToolCall();
    const missingOpen = vi.spyOn(missing.port, "openApproval");
    await expect(missing.exchange.request(missing.request)).resolves.toEqual({
      kind: "refused",
      reason: "version_missing",
    });
    expect(missingOpen).not.toHaveBeenCalled();
  });

  it.each([
    ["update_codex_entry", { id: "entry-1", summary: "Updated" }],
    ["update_event", { eventId: "event-1", title: "Updated" }],
    ["delete_event", { eventId: "event-1" }],
    ["set_event_participants", { eventId: "event-1", codexEntryIds: [] }],
    [
      "apply_ai_tree_plan",
      {
        kind: "reorganize",
        ops: [{ op: "rename", nodeId: "node-1", title: "Updated" }],
      },
    ],
  ] as const)("requires a readable version for %s", async (toolName, input) => {
    const f = makeFixture({
      toolName,
      input,
      target: {
        ...defaultTarget,
        baseVersions: null,
        ...(toolName === "apply_ai_tree_plan" && { treeStateHash: "tree" }),
      },
    });
    await f.appendToolCall();
    const openApproval = vi.spyOn(f.port, "openApproval");
    await expect(f.exchange.request(f.request)).resolves.toEqual({
      kind: "refused",
      reason: "version_missing",
    });
    expect(openApproval).not.toHaveBeenCalled();
  });

  it.each([
    ["move only", [{ op: "move", nodeId: "node-1" }], false],
    [
      "create and move",
      [{ op: "create" }, { op: "move", nodeId: "node-1" }],
      false,
    ],
    [
      "create and rename",
      [{ op: "create" }, { op: "rename", nodeId: "node-1" }],
      false,
    ],
    ["unknown op", [{ op: "delete", nodeId: "node-1" }], false],
    ["rename without nodeId", [{ op: "rename" }], false],
    ["empty ops", [], false],
    ["create only", [{ op: "create" }], true],
  ] as const)("tree plan version rule: %s", async (_label, ops, accepted) => {
    const target: AgentApprovalTarget = {
      summary: "Apply tree plan",
      treeStateHash: "tree",
      basis: null,
      baseVersions: null,
      expected: null,
    };
    const f = makeFixture({
      toolName: "apply_ai_tree_plan",
      input: { kind: "scaffold", ops },
      target,
    });
    await f.appendToolCall();
    const openApproval = vi.spyOn(f.port, "openApproval");
    const completion = f.exchange.request(f.request);
    if (!accepted) {
      await expect(completion).resolves.toMatchObject({ kind: "refused" });
      expect(openApproval).not.toHaveBeenCalled();
      return;
    }
    await f.pendingEntered;
    f.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(completion).resolves.toMatchObject({ kind: "approved" });
  });

  async function treeApproval(op: "create" | "move") {
    const sqlite = new DatabaseSync(":memory:");
    onTestFinished(() => sqlite.close());
    sqlite.exec(`
      CREATE TABLE tree_nodes (id TEXT, project_id TEXT, version INTEGER, title TEXT, parent_id TEXT);
      INSERT INTO tree_nodes VALUES
        ('scene', 'project-1', 5, 'Scene', 'from'),
        ('from', 'project-1', 1, 'From', NULL),
        ('to', 'project-1', 1, 'To', NULL);
    `);
    const readTarget = createAgentApprovalTargetReader({
      async readDb(sql, params) {
        return {
          rows: sqlite
            .prepare(sql)
            .all(...(params as never[]))
            .map((row) => Object.values(row)),
        };
      },
    });
    const toolName = "apply_ai_tree_plan";
    const input = {
      kind: "reorganize",
      ops: [
        op === "move"
          ? { op, nodeId: "scene", newParentRef: "to" }
          : {
              op,
              tempId: "tmp:new",
              nodeType: "scene",
              title: "New scene",
              parentRef: "to",
            },
      ],
    };
    const observed = await readTarget({
      projectId: "project-1",
      toolName,
      modelInput: input,
    });
    expect(observed?.baseVersions).toEqual(
      op === "move" ? [{ id: "scene", version: 5 }] : null,
    );
    const f = makeFixture({
      toolName,
      input,
      readTarget,
      observed,
      buildCard: buildAgentApprovalCard,
    });
    await f.appendToolCall();
    return { f, sqlite };
  }

  it("承認を開く前に移動先の題が変わったら構成案を開かない", async () => {
    const { f, sqlite } = await treeApproval("move");
    sqlite.exec("UPDATE tree_nodes SET title = 'Changed' WHERE id = 'to'");
    const open = vi.spyOn(f.port, "openApproval");
    await expect(
      Promise.race([f.exchange.request(f.request), f.pendingEntered]),
    ).resolves.toEqual({ kind: "refused", reason: "target_changed" });
    expect(open).not.toHaveBeenCalled();
    expect(f.dependencies.onPending).not.toHaveBeenCalled();
  });

  it("承認を開く前に作成先が消えたら読み取り不能として拒む", async () => {
    const { f, sqlite } = await treeApproval("create");
    sqlite.exec("DELETE FROM tree_nodes WHERE id = 'to'");
    await expect(
      Promise.race([f.exchange.request(f.request), f.pendingEntered]),
    ).resolves.toEqual({ kind: "refused", reason: "target_unreadable" });
    expect(f.dependencies.onPending).not.toHaveBeenCalled();
  });

  it.each(["観測側", "再読側", "両側"])(
    "%sで treeStateHash が欠けた構成案は開かない",
    async (missing) => {
      const { f } = await treeApproval("move");
      const observed = { ...f.request.observed! };
      const target = { ...observed };
      if (missing !== "再読側")
        Reflect.deleteProperty(observed, "treeStateHash");
      if (missing !== "観測側") Reflect.deleteProperty(target, "treeStateHash");
      const exchange = createAgentApprovalExchange({
        ...f.dependencies,
        readTarget: () => target,
      });
      const open = vi.spyOn(f.port, "openApproval");
      await expect(
        Promise.race([
          exchange.request({ ...f.request, observed }),
          f.pendingEntered,
        ]),
      ).resolves.toEqual({ kind: "refused", reason: "target_changed" });
      expect(open).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "移動先の改名",
      "move",
      "UPDATE tree_nodes SET title = 'Changed' WHERE id = 'to'",
    ],
    ["移動先の削除", "move", "DELETE FROM tree_nodes WHERE id = 'to'"],
    [
      "作成先の改名",
      "create",
      "UPDATE tree_nodes SET title = 'Changed' WHERE id = 'to'",
    ],
    [
      "移動先の移動",
      "move",
      "UPDATE tree_nodes SET parent_id = 'from' WHERE id = 'to'",
    ],
    [
      "対象の改名",
      "move",
      "UPDATE tree_nodes SET title = 'Changed' WHERE id = 'scene'",
    ],
    [
      "対象の移動",
      "move",
      "UPDATE tree_nodes SET parent_id = NULL WHERE id = 'scene'",
    ],
  ] as const)(
    "版が同じでも承認待ち中の%sで構成案を無効にする",
    async (_, op, change) => {
      const { f, sqlite } = await treeApproval(op);
      const completion = f.exchange.request(f.request);
      await f.pendingEntered;
      sqlite.exec(change);
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      });
      await expect(completion).resolves.toEqual({ kind: "superseded" });
      expect(f.port.readInteraction("interaction-1")?.status).toBe(
        "superseded",
      );
      expect(f.dependencies.prepareCapability).not.toHaveBeenCalled();
    },
  );

  it("supersedes changed input, disabled policy, or changed target basis", async () => {
    const changedDigest = vi
      .fn()
      .mockReturnValueOnce("digest-1")
      .mockReturnValueOnce("digest-2");
    const changedInput = makeFixture({ inputDigest: changedDigest });
    await changedInput.appendToolCall();
    const changedInputCompletion = changedInput.exchange.request(
      changedInput.request,
    );
    await changedInput.pendingEntered;
    changedInput.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(changedInputCompletion).resolves.toEqual({
      kind: "superseded",
    });
    expect(changedInput.port.readInteraction("interaction-1")?.status).toBe(
      "superseded",
    );
    expect(changedInput.dependencies.prepareCapability).not.toHaveBeenCalled();
    expect(changedInput.activated).toEqual([]);

    const policy = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const changedPolicy = makeFixture({ isPolicyAllowed: policy });
    await changedPolicy.appendToolCall();
    const changedPolicyCompletion = changedPolicy.exchange.request(
      changedPolicy.request,
    );
    await changedPolicy.pendingEntered;
    changedPolicy.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(changedPolicyCompletion).resolves.toEqual({
      kind: "superseded",
    });
    expect(changedPolicy.dependencies.prepareCapability).not.toHaveBeenCalled();
    expect(changedPolicy.activated).toEqual([]);

    const target = vi
      .fn()
      .mockReturnValueOnce(defaultTarget)
      .mockReturnValueOnce({
        ...defaultTarget,
        basis: [{ sourceKind: "event", sourceId: "event-1", version: "v2" }],
      });
    const changedBasis = makeFixture({ readTarget: target });
    await changedBasis.appendToolCall();
    const changedBasisCompletion = changedBasis.exchange.request(
      changedBasis.request,
    );
    await changedBasis.pendingEntered;
    changedBasis.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(changedBasisCompletion).resolves.toEqual({
      kind: "superseded",
    });
    expect(changedBasis.dependencies.prepareCapability).not.toHaveBeenCalled();
    expect(changedBasis.activated).toEqual([]);
    expect(
      changedBasis.port.readToolCall("run-1", {
        executionId: "execution-1",
        toolCallId: "call-1",
      }),
    ).toMatchObject({
      executionState: "failed",
    });
  });

  it("requires bodyWrite for synopsis plans before opening and again on approval", async () => {
    const input = {
      kind: "reorganize",
      ops: [
        {
          op: "create",
          tempId: "tmp:scene-1",
          parentRef: null,
          nodeType: "scene",
          title: "Scene",
          synopsis: "A short synopsis",
        },
        { op: "rename", nodeId: "node-1", title: "Renamed" },
      ],
    };
    const target: AgentApprovalTarget = {
      summary: "Apply the tree plan",
      treeStateHash: "tree",
      basis: [{ sourceKind: "tree_node", sourceId: "node-1", version: "v1" }],
      baseVersions: [{ id: "node-1", version: 1 }],
      expected: null,
    };
    const policyOff = makeFixture({
      toolName: "apply_ai_tree_plan",
      input,
      target,
      isPolicyAllowed: vi.fn((_request, requireBodyWrite) => !requireBodyWrite),
    });
    await policyOff.appendToolCall();
    const policyOffOpen = vi.spyOn(policyOff.port, "openApproval");
    await expect(
      policyOff.exchange.request(policyOff.request),
    ).resolves.toEqual({ kind: "refused", reason: "policy" });
    expect(policyOffOpen).not.toHaveBeenCalled();

    let bodyWriteChecks = 0;
    const policy: AgentApprovalExchangeDependencies<TestGrant>["isPolicyAllowed"] =
      (_request, requireBodyWrite) =>
        !requireBodyWrite || ++bodyWriteChecks === 1;
    const turnsOffWhilePending = makeFixture({
      toolName: "apply_ai_tree_plan",
      input,
      target,
      isPolicyAllowed: policy,
    });
    await turnsOffWhilePending.appendToolCall();
    const completion = turnsOffWhilePending.exchange.request(
      turnsOffWhilePending.request,
    );
    await turnsOffWhilePending.pendingEntered;
    turnsOffWhilePending.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(completion).resolves.toEqual({ kind: "superseded" });
    expect(
      turnsOffWhilePending.port.readInteraction("interaction-1")?.status,
    ).toBe("superseded");
  });

  it("compares basis independent of order and refuses unreadable targets before opening", async () => {
    const reorderedTarget = vi
      .fn()
      .mockReturnValueOnce({
        ...defaultTarget,
        basis: [
          { sourceKind: "event", sourceId: "event-2", version: "v2" },
          { sourceKind: "event", sourceId: "event-1", version: "v1" },
        ],
      })
      .mockReturnValueOnce({
        ...defaultTarget,
        basis: [
          { sourceKind: "event", sourceId: "event-1", version: "v1" },
          { sourceKind: "event", sourceId: "event-2", version: "v2" },
        ],
      });
    const reordered = makeFixture({
      input: { eventId: "event-1", title: "Updated" },
      observed: {
        ...defaultTarget,
        basis: [
          { sourceKind: "event", sourceId: "event-2", version: "v2" },
          { sourceKind: "event", sourceId: "event-1", version: "v1" },
        ],
      },
      readTarget: reorderedTarget,
    });
    await reordered.appendToolCall();
    const reorderedCompletion = reordered.exchange.request(reordered.request);
    await reordered.pendingEntered;
    reordered.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(reorderedCompletion).resolves.toMatchObject({
      kind: "approved",
    });

    const unreadable = makeFixture({ target: null });
    await unreadable.appendToolCall();
    const openApproval = vi.spyOn(unreadable.port, "openApproval");
    await expect(
      unreadable.exchange.request(unreadable.request),
    ).resolves.toEqual({
      kind: "refused",
      reason: "target_unreadable",
    });
    expect(openApproval).not.toHaveBeenCalled();
    expect(unreadable.dependencies.onPending).not.toHaveBeenCalled();
  });

  it("refuses malformed target shapes instead of rejecting the request", async () => {
    const f = makeFixture({
      readTarget: vi.fn(() => ({
        ...defaultTarget,
        basis: {} as unknown as AgentApprovalTarget["basis"],
      })),
    });
    await f.appendToolCall();
    await expect(f.exchange.request(f.request)).resolves.toEqual({
      kind: "refused",
      reason: "target_changed",
    });
  });

  it("does not activate when the issued ledger record fails", async () => {
    const f = makeFixture();
    const updateToolCall = vi
      .spyOn(f.port, "updateToolCall")
      .mockImplementation(async (runId, toolCallId, update) => {
        if (update.capabilityState === "issued")
          throw new Error("ledger write failed");
        return FakeAgentRunApprovalPort.prototype.updateToolCall.call(
          f.port,
          runId,
          toolCallId,
          update,
        );
      });
    await f.appendToolCall();
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;
    f.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(completion).resolves.toEqual({
      kind: "refused",
      reason: "port_failed",
    });
    expect(f.activated).toEqual([]);
    expect(updateToolCall).toHaveBeenCalled();
  });

  it("keeps the Run handle version aligned when failed-ledger writing fails", async () => {
    const changedTarget = vi
      .fn()
      .mockReturnValueOnce(defaultTarget)
      .mockReturnValueOnce({
        ...defaultTarget,
        basis: [{ sourceKind: "event", sourceId: "event-1", version: "v2" }],
      });
    const f = makeFixture({ readTarget: changedTarget });
    await f.appendToolCall();
    const updateToolCall = vi
      .spyOn(f.port, "updateToolCall")
      .mockImplementation(async (runId, toolCallId, update) => {
        if (update.executionState === "failed")
          throw new Error("ledger write failed");
        return FakeAgentRunApprovalPort.prototype.updateToolCall.call(
          f.port,
          runId,
          toolCallId,
          update,
        );
      });
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;
    f.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(completion).resolves.toEqual({
      kind: "refused",
      reason: "port_failed",
    });
    expect(updateToolCall).toHaveBeenCalled();
    expect(f.runVersion).toBe(f.port.readRun("run-1").version);
  });

  it("keeps the Run handle version aligned when Stop aborts immediately after invalidation", async () => {
    const changedTarget = vi
      .fn()
      .mockReturnValueOnce(defaultTarget)
      .mockReturnValueOnce({
        ...defaultTarget,
        basis: [{ sourceKind: "event", sourceId: "event-1", version: "v2" }],
      });
    const f = makeFixture({ readTarget: changedTarget });
    await f.appendToolCall();
    const invalidateApproval = vi
      .spyOn(f.port, "invalidateApproval")
      .mockImplementation(async (input) => {
        const state =
          await FakeAgentRunApprovalPort.prototype.invalidateApproval.call(
            f.port,
            input,
          );
        f.signal.abort();
        return state;
      });
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;
    f.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(completion).resolves.toEqual({ kind: "aborted" });
    expect(invalidateApproval).toHaveBeenCalledOnce();
    expect(f.runVersion).toBe(f.port.readRun("run-1").version);
  });

  it("keeps the request active while approval finishing is in progress", async () => {
    const approvalPolicyEntered = deferred<void>();
    const resumeApprovalPolicy = deferred<boolean>();
    const policy = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockImplementationOnce(() => {
        approvalPolicyEntered.resolve();
        return resumeApprovalPolicy.promise;
      });
    const f = makeFixture({ isPolicyAllowed: policy });
    await f.appendToolCall();
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;
    f.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await approvalPolicyEntered.promise;
    await expect(f.exchange.request(f.request)).resolves.toEqual({
      kind: "refused",
      reason: "duplicate",
    });
    resumeApprovalPolicy.resolve(true);
    await expect(completion).resolves.toMatchObject({ kind: "approved" });
  });

  it("settles stop before a late answer and stop during approval without activating", async () => {
    const stopped = makeFixture();
    await stopped.appendToolCall();
    const stoppedCompletion = stopped.exchange.request(stopped.request);
    await stopped.pendingEntered;
    stopped.port.stopRun("run-1");
    stopped.signal.abort();
    await expect(stoppedCompletion).resolves.toEqual({ kind: "aborted" });
    expect(
      stopped.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      }),
    ).toBe("unknown");
    expect(stopped.timers[0]?.cancelled).toBe(true);

    const policyEntered = deferred<void>();
    const resumePolicy = deferred<boolean>();
    const policy = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(() => {
        policyEntered.resolve();
        return resumePolicy.promise;
      });
    const duringApproval = makeFixture({ isPolicyAllowed: policy });
    await duringApproval.appendToolCall();
    const duringApprovalCompletion = duringApproval.exchange.request(
      duringApproval.request,
    );
    await duringApproval.pendingEntered;
    duringApproval.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await policyEntered.promise;
    duringApproval.port.stopRun("run-1");
    duringApproval.signal.abort();
    resumePolicy.resolve(true);
    await expect(duringApprovalCompletion).resolves.toEqual({
      kind: "aborted",
    });
    expect(duringApproval.activated).toEqual([]);
  });

  it.each(["decideApproval", "issued ledger write"] as const)(
    "does not activate when abort arrives during %s",
    async (stage) => {
      const entered = deferred<void>();
      const resume = deferred<void>();
      const f = makeFixture();
      await f.appendToolCall();
      if (stage === "decideApproval") {
        vi.spyOn(f.port, "decideApproval").mockImplementation(async (input) => {
          const state =
            await FakeAgentRunApprovalPort.prototype.decideApproval.call(
              f.port,
              input,
            );
          entered.resolve();
          await resume.promise;
          return state;
        });
      } else {
        vi.spyOn(f.port, "updateToolCall").mockImplementation(
          async (runId, toolCallId, update) => {
            const state =
              await FakeAgentRunApprovalPort.prototype.updateToolCall.call(
                f.port,
                runId,
                toolCallId,
                update,
              );
            if (update.capabilityState === "issued") {
              entered.resolve();
              await resume.promise;
            }
            return state;
          },
        );
      }
      const completion = f.exchange.request(f.request);
      await f.pendingEntered;
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      });
      await entered.promise;
      f.signal.abort();
      resume.resolve();
      await expect(completion).resolves.toEqual({ kind: "aborted" });
      expect(f.activated).toEqual([]);
    },
  );

  it.each(["workspace switch", "quit"] as const)(
    "leaves the nonterminal approval pending on %s without more port calls",
    async () => {
      const f = makeFixture();
      await f.appendToolCall();
      const completion = f.exchange.request(f.request);
      await f.pendingEntered;
      const decide = vi.spyOn(f.port, "decideApproval");
      const invalidate = vi.spyOn(f.port, "invalidateApproval");
      const update = vi.spyOn(f.port, "updateToolCall");
      f.signal.abort();
      await expect(completion).resolves.toEqual({ kind: "aborted" });
      expect(f.port.readRun("run-1").status).toBe("waiting_approval");
      expect(f.port.readInteraction("interaction-1")?.status).toBe("pending");
      expect(decide).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(
        f.port.readToolCall("run-1", {
          executionId: "execution-1",
          toolCallId: "call-1",
        }),
      ).toMatchObject({
        capabilityState: "awaiting_approval",
        executionState: "pending",
      });
    },
  );

  it("treats changes to content hashes and basis length as superseded", async () => {
    for (const basis of [
      [{ sourceKind: "event", sourceId: "event-1", contentHash: "hash-2" }],
      [
        { sourceKind: "event", sourceId: "event-1", version: "v1" },
        { sourceKind: "event", sourceId: "event-2", version: "v2" },
      ],
    ] as const) {
      const readTarget = vi
        .fn<AgentApprovalExchangeDependencies<TestGrant>["readTarget"]>()
        .mockReturnValueOnce(defaultTarget)
        .mockReturnValueOnce({ ...defaultTarget, basis });
      const f = makeFixture({ readTarget });
      await f.appendToolCall();
      const completion = f.exchange.request(f.request);
      await f.pendingEntered;
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      });
      await expect(completion).resolves.toEqual({ kind: "superseded" });
      expect(f.dependencies.prepareCapability).not.toHaveBeenCalled();
      expect(f.activated).toEqual([]);
    }
  });

  it("refuses a new participant approval without the participant basis even with no card builder", async () => {
    const participants = await participantApproval();
    participants.preview.mockRejectedValue(new Error("preview unavailable"));
    const target = await participants.options.readTarget({
      projectId: "project-1",
      toolName: participants.options.toolName,
      modelInput: participants.options.input,
    });
    if (!target) throw new Error("participant target is missing");
    const f = makeFixture({
      ...participants.options,
      target,
      buildCard: undefined,
    });
    await f.appendToolCall();
    const openApproval = vi.spyOn(f.port, "openApproval");
    await expect(f.exchange.request(f.request)).resolves.toEqual({
      kind: "refused",
      reason: "input_unsupported",
    });
    expect(openApproval).not.toHaveBeenCalled();
  });

  it("supersedes an approved participant card when hidden changes before the reread", async () => {
    const participants = await participantApproval();
    const f = makeFixture(participants.options);
    await f.appendToolCall();
    const completion = f.exchange.request(f.request);
    expect(await Promise.race([f.pendingEntered, completion])).toBeUndefined();
    expect(
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      }),
    ).toBe("accepted");
    participants.hideParticipant();
    await expect(completion).resolves.toEqual({ kind: "superseded" });
    expect(f.port.readInteraction("interaction-1")?.status).toBe("superseded");
    expect(f.dependencies.prepareCapability).not.toHaveBeenCalled();
  });

  it("supersedes if the approval policy throws and refuses an unpreparable grant", async () => {
    const policy = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockImplementationOnce(() => {
        throw new Error("policy unavailable");
      });
    const f = makeFixture({ isPolicyAllowed: policy });
    await f.appendToolCall();
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;
    f.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(completion).resolves.toEqual({ kind: "superseded" });
    expect(f.dependencies.prepareCapability).not.toHaveBeenCalled();
    expect(f.activated).toEqual([]);

    for (const prepareCapability of [
      vi.fn(() => null),
      vi.fn(() => {
        throw new Error("prepare failed");
      }),
    ]) {
      const unprepared = makeFixture({ prepareCapability });
      await unprepared.appendToolCall();
      const pending = unprepared.exchange.request(unprepared.request);
      await unprepared.pendingEntered;
      unprepared.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      });
      await expect(pending).resolves.toEqual({
        kind: "refused",
        reason: "port_failed",
      });
      expect(unprepared.activated).toEqual([]);
      expect(
        unprepared.port.readToolCall("run-1", {
          executionId: "execution-1",
          toolCallId: "call-1",
        }),
      ).toMatchObject({
        capabilityState: "awaiting_approval",
        executionState: "pending",
      });
    }
  });

  it("prepares the frozen request snapshot with the approval-time target", async () => {
    const input = { eventId: "event-1", title: "original" };
    const initialTarget: AgentApprovalTarget = {
      ...defaultTarget,
      basis: [
        ...defaultTarget.basis!,
        { sourceKind: "event", sourceId: "event-2", version: "v2" },
      ],
      baseVersions: [
        { id: "event-1", version: 7 },
        { id: "event-2", version: 9 },
      ],
    };
    const approvalTarget: AgentApprovalTarget = {
      ...initialTarget,
      baseVersions: [...initialTarget.baseVersions!].reverse(),
    };
    const readTarget = vi
      .fn<AgentApprovalExchangeDependencies<TestGrant>["readTarget"]>()
      .mockReturnValueOnce(initialTarget)
      .mockReturnValueOnce(approvalTarget);
    const f = makeFixture({ input, target: initialTarget, readTarget });
    await f.appendToolCall();
    const prepare = vi.spyOn(f.dependencies, "prepareCapability");
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;
    input.title = "mutated while waiting";
    f.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(completion).resolves.toMatchObject({ kind: "approved" });
    expect(prepare).toHaveBeenCalledOnce();
    const [preparedRequest, preparedTarget] = prepare.mock.calls[0]!;
    expect(preparedRequest.modelInput).toEqual({
      eventId: "event-1",
      title: "original",
    });
    expect(Object.isFrozen(preparedRequest.modelInput)).toBe(true);
    expect(preparedTarget.baseVersions).toEqual(approvalTarget.baseVersions);
  });

  it.each(["decision failure", "closed interaction"] as const)(
    "refuses without preparing a capability after %s",
    async (failure) => {
      const f = makeFixture();
      await f.appendToolCall();
      const prepare = vi.spyOn(f.dependencies, "prepareCapability");
      const completion = f.exchange.request(f.request);
      await f.pendingEntered;
      if (failure === "decision failure") {
        vi.spyOn(f.port, "decideApproval").mockRejectedValueOnce(
          new Error("decision failed"),
        );
      } else {
        await f.request.run.transact((expectedVersion) =>
          FakeAgentRunApprovalPort.prototype.decideApproval.call(f.port, {
            runId: f.request.run.runId,
            expectedVersion,
            interactionId: "interaction-1",
            interactionVersion: 0,
            decision: "rejected",
          }),
        );
      }
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      });
      await expect(completion).resolves.toEqual({
        kind: "refused",
        reason: "port_failed",
      });
      expect(prepare).not.toHaveBeenCalled();
      expect(f.activated).toEqual([]);
    },
  );

  it("checks the Run version returned by the approval decision", async () => {
    const f = makeFixture();
    await f.appendToolCall();
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;
    const base = f.runVersion;
    const decide = f.port.decideApproval.bind(f.port);
    const decision = vi
      .spyOn(f.port, "decideApproval")
      .mockImplementationOnce(async (input) => ({
        ...(await decide(input)),
        version: input.expectedVersion + 2,
      }));
    f.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    const outcome = await completion;
    expect(decision).toHaveBeenCalledOnce();
    expect({ outcome, version: f.runVersion, activated: f.activated }).toEqual({
      outcome: { kind: "refused", reason: "port_failed" },
      version: base,
      activated: [],
    });
  });

  it.each([0, -1, 1.5])(
    "refuses an approval decision with a Run version delta of %s",
    async (delta) => {
      const f = makeFixture();
      await f.appendToolCall();
      const completion = f.exchange.request(f.request);
      await f.pendingEntered;
      const base = f.runVersion;
      const decide = f.port.decideApproval.bind(f.port);
      const decision = vi
        .spyOn(f.port, "decideApproval")
        .mockImplementationOnce(async (input) => ({
          ...(await decide(input)),
          version: input.expectedVersion + delta,
        }));
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      });
      await expect(completion).resolves.toEqual({
        kind: "refused",
        reason: "port_failed",
      });
      expect(decision).toHaveBeenCalledOnce();
      expect(f.runVersion).toBe(base);
      expect(f.activationTtls).toEqual([]);
      expect(f.activated).toEqual([]);
    },
  );

  it.each(["null", "throws", "null basis"] as const)(
    "supersedes without activation when approval target %s",
    async (change) => {
      const readTarget = vi
        .fn<AgentApprovalExchangeDependencies<TestGrant>["readTarget"]>()
        .mockReturnValueOnce(defaultTarget);
      if (change === "null") readTarget.mockReturnValueOnce(null);
      else if (change === "throws")
        readTarget.mockImplementationOnce(() => {
          throw new Error("target read failed");
        });
      else readTarget.mockReturnValueOnce({ ...defaultTarget, basis: null });
      const f = makeFixture({ readTarget });
      await f.appendToolCall();
      const prepare = vi.spyOn(f.dependencies, "prepareCapability");
      const completion = f.exchange.request(f.request);
      await f.pendingEntered;
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      });
      await expect(completion).resolves.toEqual({ kind: "superseded" });
      expect(prepare).not.toHaveBeenCalled();
      expect(f.activated).toEqual([]);
    },
  );

  it.each(["timer", "pending"] as const)(
    "invalidates the opened interaction when %s setup fails",
    async (failure) => {
      const f = makeFixture({
        ...(failure === "timer"
          ? {
              setTimer: vi.fn(() => {
                throw new Error("timer failed");
              }),
            }
          : {
              onPending: vi.fn(() => {
                throw new Error("notify failed");
              }),
            }),
      });
      await f.appendToolCall();
      await expect(f.exchange.request(f.request)).resolves.toEqual({
        kind: "refused",
        reason: "port_failed",
      });
      expect(f.port.readRun("run-1")).toMatchObject({
        status: "running",
        version: 2,
      });
      expect(f.runVersion).toBe(f.port.readRun("run-1").version);
      expect(f.port.readInteraction("interaction-1")?.status).toBe(
        "superseded",
      );
    },
  );

  it("marks the ledger failed when the post-approval capability timer throws", async () => {
    let calls = 0;
    const f = makeFixture({
      setTimer: vi.fn((_ms, _callback) => {
        if (++calls === 2) throw new Error("capability timer failed");
        return () => {};
      }),
    });
    await f.appendToolCall();
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;
    f.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(completion).resolves.toMatchObject({
      kind: "refused",
      reason: "port_failed",
    });
    expect(f.activated).toEqual([]);
    expect(
      f.port.readToolCall("run-1", {
        executionId: "execution-1",
        toolCallId: "call-1",
      }),
    ).toMatchObject({
      capabilityState: "issued",
      executionState: "failed",
    });
  });

  it("returns aborted when updateToolCall fails after the signal aborts", async () => {
    const f = makeFixture();
    await f.appendToolCall();
    const originalUpdate = f.port.updateToolCall.bind(f.port);
    const update = vi
      .spyOn(f.port, "updateToolCall")
      .mockImplementation(async (runId, toolCallId, value) => {
        if (value.capabilityState === "issued") {
          f.signal.abort();
          throw new Error("port stopped");
        }
        return originalUpdate(runId, toolCallId, value);
      });
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;
    f.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(completion).resolves.toEqual({
      kind: "aborted",
    });
    expect(update).toHaveBeenCalled();
  });

  it("does not activate when the issued ledger update races finalization and abort", async () => {
    const f = makeFixture();
    await f.appendToolCall();
    const originalUpdate = f.port.updateToolCall.bind(f.port);
    vi.spyOn(f.port, "updateToolCall").mockImplementation(
      async (runId, key, update) => {
        if (update.capabilityState === "issued") {
          f.port.beginFinalizingRun(runId);
          f.signal.abort();
        }
        return originalUpdate(runId, key, update);
      },
    );
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;
    f.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });

    await expect(completion).resolves.toEqual({ kind: "aborted" });
    expect(f.activated).toEqual([]);
    expect(f.port.readRun("run-1").status).toBe("finalizing");
    expect(
      f.port.readToolCall("run-1", {
        executionId: "execution-1",
        toolCallId: "call-1",
      }),
    ).toMatchObject({ capabilityState: "issued", executionState: "pending" });
  });

  it("skips pending notification when the wait settles during timer setup", async () => {
    const control: { exchange?: TestExchange } = {};
    const f = makeFixture({
      setTimer: (ms) => {
        if (ms === 1_800_000) {
          control.exchange?.resolve({
            interactionId: "interaction-1",
            senderId: 11,
            projectId: "project-1",
            decision: "approved",
          });
        }
        return () => {};
      },
    });
    control.exchange = f.exchange;
    await f.appendToolCall();
    await expect(f.exchange.request(f.request)).resolves.toMatchObject({
      kind: "approved",
    });
    expect(f.dependencies.onPending).not.toHaveBeenCalled();
  });

  it("times out after 30 minutes, interrupts the run, and leaves the interaction pending", async () => {
    const f = makeFixture();
    await f.appendToolCall();
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;
    expect(AGENT_APPROVAL_WAIT_TIMEOUT_MS).toBe(1_800_000);
    expect(f.timers[0]?.ms).toBe(AGENT_APPROVAL_WAIT_TIMEOUT_MS);
    f.fireTimer();
    await expect(completion).resolves.toEqual({ kind: "timeout" });
    expect(f.port.readRun("run-1").status).toBe("interrupted");
    expect(f.port.readInteraction("interaction-1")?.status).toBe("pending");
    expect(f.dependencies.prepareCapability).not.toHaveBeenCalled();
    expect(f.activated).toEqual([]);
    expect(
      f.port.readToolCall("run-1", {
        executionId: "execution-1",
        toolCallId: "call-1",
      }),
    ).toMatchObject({
      capabilityState: "awaiting_approval",
      executionState: "pending",
    });
    expect(f.timers[0]?.cancelled).toBe(true);
    expect(
      f.exchange.resolve({
        interactionId: "interaction-1",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      }),
    ).toBe("unknown");
  });

  it("refuses an oversized UTF-8 summary without truncating or opening", async () => {
    const f = makeFixture({
      target: {
        ...defaultTarget,
        summary: `${"x".repeat(65_533)}😀`,
      },
    });
    await f.appendToolCall();
    const openApproval = vi.spyOn(f.port, "openApproval");
    await expect(f.exchange.request(f.request)).resolves.toEqual({
      kind: "refused",
      reason: "request_too_large",
    });
    expect(openApproval).not.toHaveBeenCalled();
    expect(f.dependencies.onPending).not.toHaveBeenCalled();
  });

  it("does not issue from a saved approved interaction without a live request", async () => {
    const f = makeFixture();
    await f.appendToolCall();
    const opened = await f.request.run.transact((expectedVersion) =>
      f.port.openApproval({
        runId: f.request.run.runId,
        expectedVersion,
        interactionId: "saved-interaction",
        executionId: f.request.executionId,
        toolCallId: f.request.toolCallId,
        toolName: f.request.toolName,
        argsDigest: "digest-1",
        request: "Saved approved request",
        targetBasis: defaultTarget.basis,
      }),
    );
    await f.request.run.transact((expectedVersion) =>
      f.port.decideApproval({
        runId: f.request.run.runId,
        expectedVersion,
        interactionId: "saved-interaction",
        interactionVersion: opened.interactionVersion,
        decision: "approved",
      }),
    );
    expect(
      f.exchange.resolve({
        interactionId: "saved-interaction",
        senderId: 11,
        projectId: "project-1",
        decision: "approved",
      }),
    ).toBe("unknown");
    expect(f.activated).toEqual([]);
    const completion = f.exchange.request(f.request);
    await f.pendingEntered;
    expect(f.activated).toEqual([]);
    f.exchange.resolve({
      interactionId: "interaction-1",
      senderId: 11,
      projectId: "project-1",
      decision: "approved",
    });
    await expect(completion).resolves.toMatchObject({ kind: "approved" });
    expect(f.activated).toHaveLength(1);
    await expect(f.exchange.request(f.request)).resolves.toEqual({
      kind: "refused",
      reason: "port_failed",
    });
    expect(f.activated).toHaveLength(1);
  });
});

import { ipcMain } from "electron";
import { describe, expect, it, vi } from "vitest";
import {
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_BEGIN_COMMAND,
  AGENT_APPROVAL_GET_COMMAND,
  parseAgentApprovalBeginResult,
} from "../shared/agentApprovalChannel.js";
import { AGENT_RUN_NOTIFY_COMMAND } from "../shared/agentRunLifecycleWire.js";
import { IPC_TIMEOUT_MS } from "../shared/ipcCallerTimeouts.js";
import { IPC, type NapiBackendLike } from "../shared/ipcContract.js";
import { buildAgentApprovalCard } from "./agentApprovalCardDispatch.js";
import { AGENT_APPROVAL_WAIT_TIMEOUT_MS } from "./agentApprovalExchange.js";
import {
  createLegacyAgentApprovalHold,
  type LegacyAgentApprovalHold,
} from "./agentApprovalLegacyHold.js";
import { createMainAgentApprovalExchange } from "./agentApprovalMainReads.js";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import { createAgentApprovalIpcWiring } from "./agentApprovalWiring.js";
import { FakeAgentRunApprovalPort } from "./agentRunApprovalPort.fake.js";
import type {
  AgentRunResolution,
  AgentRunResolver,
} from "./agentRunRecorderPort.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import {
  AGENT_TOOL_COMMANDS,
  agentAuthorityRequestId,
  registerIpcRouter,
  type LegacyRunRecording,
} from "./ipc.js";
import type { ProfileEgressGate } from "./profileEgress.js";
import { getWindow } from "./windows.js";

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: { handle: vi.fn() },
}));
vi.mock("./shellCommands.js", () => ({
  buildShellCommandHandlers: () => ({}),
  registerShellBridgeHandlers: vi.fn(),
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: vi.fn(),
  getWindow: vi.fn(),
  hasPanelWindow: vi.fn(),
  openPanelWindow: vi.fn(),
}));

type Exchange = ReturnType<typeof createMainAgentApprovalExchange>;
type Observation = Parameters<Exchange["observeResponse"]>[0];
type OpenApproval = NonNullable<
  Awaited<ReturnType<Exchange["observeResponse"]>>
>;

const sender = { id: 42, isDestroyed: () => false };
const callerIdentity = {
  senderId: sender.id,
  workspaceId: "/tmp/workspace",
  profileId: "profile",
  callerId: "caller",
  callerEpoch: 1,
  sessionId: "session",
};
const runKey = {
  senderId: sender.id,
  operationId: "turn",
  projectId: "project",
};
const auditContext = {
  expectedWorkspacePath: callerIdentity.workspaceId,
  operationId: runKey.operationId,
  projectId: runKey.projectId,
  executionId: "execution",
  parentExecutionId: null,
  pathId: "chat_agent_main",
};
const args = {
  messages: [],
  tools: [],
  auditContext,
  chatMessageId: "message",
};
const SEND_AGENT_MESSAGE = "send_agent_message";
const callKey = (toolCallId: string) => ({
  senderId: sender.id,
  executionId: auditContext.executionId,
  toolCallId,
});
const protectedCall = (id: string, title = id) => ({
  type: "tool_use",
  id,
  name: "create_foreshadow",
  input: { title },
});
const unavailable = { kind: "refused", reason: "unavailable" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function fixture({ realExchange = false, register = true } = {}) {
  const dbExecute = vi.fn(async () =>
    JSON.stringify({
      rows: [
        {
          ai_policy:
            '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
        },
      ],
    }),
  );
  const profile = {
    restricted: false,
    activating: false,
    unavailable: false,
    isIssuedCallerIdentity: (identity: unknown) => identity === callerIdentity,
  };
  const onChanged = vi.fn();
  const runs = createAgentApprovalRuns({ onChanged });
  const waits = createAgentApprovalWaits({ max: register ? 1024 : 0 });
  const isCurrent = vi.fn(() => true);
  const run: Extract<AgentRunResolution, { kind: "recorded" }> = {
    kind: "recorded",
    runId: "run",
    isCurrent,
    transact: (op) => op(recorder.readRun(run.runId).version),
  };
  const recorder = Object.assign(new FakeAgentRunApprovalPort(), {
    resolveRun: vi.fn<AgentRunResolver["resolveRun"]>(() => run),
  });
  const observeResponse = vi.fn<Exchange["observeResponse"]>();
  const resolve = vi.fn<Exchange["resolve"]>(() => "accepted");
  const getAwaiting = vi.fn<Exchange["getAwaiting"]>(() => null);
  const open =
    vi.fn<
      (
        call: Observation,
        ...input: Parameters<OpenApproval>
      ) => ReturnType<OpenApproval>
    >();
  const onPending =
    vi.fn<Parameters<typeof createMainAgentApprovalExchange>[1]["onPending"]>();
  const setTimer = vi.fn((_ms: number, _expire: () => void) => vi.fn());
  const createExchange = vi.fn<
    NonNullable<
      Parameters<typeof createLegacyAgentApprovalHold>[0]["createExchange"]
    >
  >((_, options) => {
    onPending.mockImplementation(options.onPending);
    open.mockImplementation(async (call) => {
      onPending({
        ...call,
        interactionId: `pending-${call.toolCallId}`,
        summary: "summary",
      });
      return { kind: "rejected" };
    });
    observeResponse.mockImplementation(
      async (call) => (handle, signal) => open(call, handle, signal),
    );
    return {
      observeResponse,
      resolve,
      getAwaiting,
      recordExecution: vi.fn(),
    };
  });
  const hold = createLegacyAgentApprovalHold({
    backend: { dbExecute },
    profile,
    recorder,
    runs,
    waits,
    ...(realExchange ? {} : { createExchange }),
    newId: () => "real-interaction",
    setTimer,
    now: () => 0,
  });
  const senderIsCurrent = vi.fn(() => true);
  const submit = (
    overrides: Partial<Parameters<LegacyAgentApprovalHold>[0]> = {},
  ) =>
    hold({
      sender,
      callerIdentity,
      args,
      model: "model",
      senderIsCurrent,
      response: { blocks: [protectedCall("first"), protectedCall("second")] },
      ...overrides,
    });
  return {
    dbExecute,
    profile,
    recorder,
    runs,
    waits,
    hold,
    submit,
    senderIsCurrent,
    isCurrent,
    run,
    onChanged,
    createExchange,
    observeResponse,
    open,
    onPending,
    resolve,
    getAwaiting,
    setTimer,
  };
}

async function recordToolCall(
  recorder: FakeAgentRunApprovalPort,
  runId: string,
  block: ReturnType<typeof protectedCall>,
) {
  recorder.createRunningRun(runId);
  const argsDigest = agentToolInputDigest(block.name, block.input);
  if (!argsDigest) throw new Error("Expected a tool digest");
  await recorder.appendToolCalls(runId, [
    {
      toolCallId: block.id,
      name: block.name,
      argsDigest,
      canonicalArgs: block.input,
      executionId: auditContext.executionId,
      chatMessageId: args.chatMessageId,
      mainOwnedProvenanceId: "",
      model: "model",
      capabilityState: "not_issued",
      executionState: "pending",
    },
  ]);
}

describe("legacy approval hold", () => {
  it("observes in response order and registers a wait before reporting it opened", async () => {
    const f = fixture();
    const firstObservation = deferred<OpenApproval>();
    f.observeResponse.mockReturnValueOnce(firstObservation.promise);
    const hold = vi.spyOn(f.runs, "hold");
    const begin = vi.spyOn(f.runs, "begin");
    const register = vi.spyOn(f.waits, "register");
    const opened = vi.spyOn(f.runs, "opened");
    const pending = f.submit();
    expect(f.observeResponse).toHaveBeenCalledOnce();
    expect(hold).not.toHaveBeenCalled();
    firstObservation.resolve((run, signal) =>
      f.open(f.observeResponse.mock.calls[0][0], run, signal),
    );
    await expect(pending).resolves.toBeUndefined();

    expect(f.recorder.resolveRun).toHaveBeenCalledExactlyOnceWith({
      senderId: sender.id,
      projectId: runKey.projectId,
      executionId: auditContext.executionId,
    });
    expect(f.createExchange).toHaveBeenCalledExactlyOnceWith(
      {
        backend: { dbExecute: f.dbExecute },
        profile: f.profile,
        identity: callerIdentity,
        projectId: runKey.projectId,
        sender,
        senderIsCurrent: f.senderIsCurrent,
      },
      expect.objectContaining({
        port: f.recorder,
        buildCard: buildAgentApprovalCard,
      }),
    );
    expect(
      f.observeResponse.mock.calls.map(([call]) => call.toolCallId),
    ).toEqual(["first", "second"]);
    expect(f.observeResponse).toHaveBeenLastCalledWith({
      ...callKey("second"),
      projectId: runKey.projectId,
      chatMessageId: args.chatMessageId,
      toolName: "create_foreshadow",
      model: "model",
      modelInput: { title: "second" },
    });
    expect(hold.mock.calls.map(([, call]) => call.toolCallId)).toEqual([
      "first",
      "second",
    ]);
    expect(f.open).not.toHaveBeenCalled();

    for (const [index, id] of ["first", "second"].entries()) {
      await expect(begin(callKey(id))).resolves.toEqual({ kind: "rejected" });
      expect(f.waits.get(`pending-${id}`)).toEqual({
        ...callKey(id),
        projectId: runKey.projectId,
        resolve: f.resolve,
        getAwaiting: f.getAwaiting,
      });
      const order = [begin, f.open, f.onPending, register, opened].map(
        (mock) => mock.mock.invocationCallOrder[index],
      );
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(opened).toHaveBeenNthCalledWith(index + 1, {
        ...callKey(id),
        interactionId: `pending-${id}`,
      });
    }
  });

  it.each(["resolves", "rejects"] as const)(
    "ends a stalled first observation at the deadline even if it later %s",
    async (settlement) => {
      const f = fixture();
      const observation = deferred<OpenApproval>();
      f.observeResponse.mockReturnValueOnce(observation.promise);
      const hold = vi.spyOn(f.runs, "hold");

      const pending = f.submit();
      expect(f.observeResponse).toHaveBeenCalledOnce();
      expect(f.setTimer).toHaveBeenCalledExactlyOnceWith(
        IPC_TIMEOUT_MS,
        expect.any(Function),
      );
      await Promise.resolve();
      expect(f.setTimer.mock.results[0].value).not.toHaveBeenCalled();
      f.setTimer.mock.calls[0][1]();
      await expect(pending).resolves.toBeUndefined();
      expect(f.setTimer.mock.results[0].value).toHaveBeenCalledOnce();
      expect(hold).not.toHaveBeenCalled();

      if (settlement === "resolves") observation.resolve(vi.fn());
      else observation.reject(new Error("late observation failure"));
      await Promise.resolve();
      expect(hold).not.toHaveBeenCalled();
      expect(f.observeResponse).toHaveBeenCalledOnce();
    },
  );

  it("keeps the first hold when the second observation reaches the same deadline", async () => {
    const f = fixture();
    const secondStarted = deferred<void>();
    const secondObservation = deferred<OpenApproval>();
    f.observeResponse
      .mockResolvedValueOnce(vi.fn())
      .mockImplementationOnce(() => {
        secondStarted.resolve(undefined);
        return secondObservation.promise;
      });
    const hold = vi.spyOn(f.runs, "hold");

    const pending = f.submit();
    expect(f.setTimer).toHaveBeenCalledExactlyOnceWith(
      IPC_TIMEOUT_MS,
      expect.any(Function),
    );
    await secondStarted.promise;
    f.setTimer.mock.calls[0][1]();
    await expect(pending).resolves.toBeUndefined();

    expect(f.setTimer).toHaveBeenCalledOnce();
    expect(f.setTimer.mock.results[0].value).toHaveBeenCalledOnce();
    expect(hold).toHaveBeenCalledExactlyOnceWith(
      runKey,
      { executionId: auditContext.executionId, toolCallId: "first" },
      expect.any(Function),
    );
    expect(hold.mock.results[0].value).toBe(true);
  });

  it("clears the observation timer when all calls finish in time", async () => {
    const f = fixture();

    await expect(f.submit()).resolves.toBeUndefined();

    expect(f.observeResponse).toHaveBeenCalledTimes(2);
    expect(f.setTimer).toHaveBeenCalledExactlyOnceWith(
      IPC_TIMEOUT_MS,
      expect.any(Function),
    );
    expect(f.setTimer.mock.results[0].value).toHaveBeenCalledOnce();
  });

  it.each([
    "operationId",
    "projectId",
    "executionId",
    "chatMessageId",
    "callerIdentity",
  ])("requires %s before resolving a run", async (missing) => {
    const f = fixture();
    const request =
      missing === "chatMessageId"
        ? { ...args, chatMessageId: "" }
        : { ...args, auditContext: { ...auditContext, [missing]: undefined } };
    await expect(
      f.submit(
        missing === "callerIdentity"
          ? { callerIdentity: undefined }
          : { args: request },
      ),
    ).resolves.toBeUndefined();
    expect(f.recorder.resolveRun).not.toHaveBeenCalled();
    expect(f.createExchange).not.toHaveBeenCalled();
  });

  it("ignores the research subagent, lost senders and responses without a valid protected call", async () => {
    const f = fixture();
    for (const overrides of [
      {
        args: {
          ...args,
          auditContext: { ...auditContext, pathId: "agent_research_subagent" },
        },
      },
      { senderIsCurrent: () => false },
      {
        response: {
          blocks: [
            { ...protectedCall("unprotected"), name: "get_scene" },
            { ...protectedCall("bad-input"), input: [] },
            { ...protectedCall("class-instance"), input: new Date(0) },
            protectedCall(""),
            { ...protectedCall("unreadable"), inputUnreadable: true },
          ],
        },
      },
    ])
      await expect(f.submit(overrides)).resolves.toBeUndefined();
    expect(f.recorder.resolveRun).not.toHaveBeenCalled();
    expect(f.createExchange).not.toHaveBeenCalled();
  });

  it.each(["restricted", "activating", "unavailable"] as const)(
    "ignores a %s profile",
    async (state) => {
      const f = fixture();
      f.profile[state] = true;
      await expect(f.submit()).resolves.toBeUndefined();
      expect(f.recorder.resolveRun).not.toHaveBeenCalled();
      expect(f.createExchange).not.toHaveBeenCalled();
    },
  );

  it.each(["not_recording", "unrecorded"] as const)(
    "requires a recorded run (%s)",
    async (kind) => {
      const f = fixture();
      f.recorder.resolveRun.mockReturnValue({ kind });
      await expect(f.submit()).resolves.toBeUndefined();
      expect(f.recorder.resolveRun).toHaveBeenCalledOnce();
      expect(f.createExchange).not.toHaveBeenCalled();
    },
  );

  it.each(["sender", "run", "profile"] as const)(
    "stops after observing if the %s is no longer current",
    async (lost) => {
      const f = fixture();
      const observation = deferred<OpenApproval>();
      f.observeResponse.mockReturnValueOnce(observation.promise);
      const pending = f.submit();
      expect(f.observeResponse).toHaveBeenCalledOnce();
      if (lost === "sender") f.senderIsCurrent.mockReturnValue(false);
      if (lost === "run") f.isCurrent.mockReturnValue(false);
      if (lost === "profile") f.profile.activating = true;
      observation.resolve(vi.fn());
      await expect(pending).resolves.toBeUndefined();
      expect(f.observeResponse).toHaveBeenCalledOnce();
      expect(f.setTimer.mock.results[0].value).toHaveBeenCalledOnce();
      await expect(f.runs.begin(callKey("first"))).resolves.toEqual(
        unavailable,
      );
      await expect(f.runs.begin(callKey("second"))).resolves.toEqual(
        unavailable,
      );
    },
  );

  it("skips null, rejected and thrown observations and continues with the next call", async () => {
    const f = fixture();
    f.observeResponse
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("read failed"))
      .mockImplementationOnce(() => {
        throw new Error("read failed");
      });
    const ids = ["null", "rejected", "thrown", "valid"];
    await expect(
      f.submit({ response: { blocks: ids.map((id) => protectedCall(id)) } }),
    ).resolves.toBeUndefined();
    for (const id of ids.slice(0, 3)) {
      await expect(f.runs.begin(callKey(id))).resolves.toEqual(unavailable);
    }
    await expect(f.runs.begin(callKey("valid"))).resolves.toEqual({
      kind: "rejected",
    });
  });

  it("leaves a run closed if Stop arrives during observation", async () => {
    const f = fixture();
    const observation = deferred<OpenApproval>();
    f.observeResponse.mockReturnValueOnce(observation.promise);
    const hold = vi.spyOn(f.runs, "hold");
    const pending = f.submit();
    expect(f.observeResponse).toHaveBeenCalledOnce();
    f.runs.close(runKey, "stopped");
    observation.resolve(vi.fn());
    await expect(pending).resolves.toBeUndefined();
    expect(hold.mock.results.map(({ value }) => value)).toEqual([false, false]);
    await expect(f.runs.begin(callKey("first"))).resolves.toEqual(unavailable);
    await expect(f.runs.begin(callKey("second"))).resolves.toEqual(unavailable);
  });

  it("keeps the first hold when the same reply repeats a call ID", async () => {
    const f = fixture();
    const hold = vi.spyOn(f.runs, "hold");
    await expect(
      f.submit({
        response: {
          blocks: [
            protectedCall("same", "original"),
            protectedCall("same", "duplicate"),
          ],
        },
      }),
    ).resolves.toBeUndefined();
    expect(hold.mock.results.map(({ value }) => value)).toEqual([true, false]);
    await expect(f.runs.begin(callKey("same"))).resolves.toEqual({
      kind: "rejected",
    });
    expect(f.open).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ modelInput: { title: "original" } }),
      f.run,
      expect.any(AbortSignal),
    );
    await expect(f.runs.begin(callKey("same"))).resolves.toEqual(unavailable);
  });

  it.each([true, false])(
    "opens with the main exchange and handles wait registration (%s)",
    async (register) => {
      const f = fixture({ realExchange: true, register });
      const block = protectedCall("first");
      await recordToolCall(f.recorder, f.run.runId, block);
      const opened = vi.spyOn(f.runs, "opened");
      await expect(
        f.submit({ response: { blocks: [block] } }),
      ).resolves.toBeUndefined();
      expect(f.dbExecute).not.toHaveBeenCalled();

      const wiring = createAgentApprovalIpcWiring(f);
      const result = wiring.begin(callKey(block.id));
      const query = {
        senderId: sender.id,
        projectId: runKey.projectId,
        interactionId: "real-interaction",
      };
      try {
        if (register) {
          await vi.waitFor(async () =>
            expect(await wiring.get(query)).toMatchObject({
              kind: "awaiting",
              card: { toolName: block.name },
            }),
          );
          expect(opened).toHaveBeenCalledExactlyOnceWith({
            ...callKey(block.id),
            interactionId: query.interactionId,
          });
          expect(f.recorder.readInteraction(query.interactionId)).toMatchObject(
            { status: "pending" },
          );
          expect(await wiring.answer({ ...query, decision: "rejected" })).toBe(
            "accepted",
          );
          await expect(result).resolves.toEqual({ kind: "rejected" });
        } else {
          await expect(result).resolves.toEqual({
            kind: "refused",
            reason: "port_failed",
          });
          expect(opened).not.toHaveBeenCalled();
          expect(f.waits.size).toBe(0);
          expect(f.setTimer.mock.calls.map(([ms]) => ms)).toEqual([
            IPC_TIMEOUT_MS,
            AGENT_APPROVAL_WAIT_TIMEOUT_MS,
          ]);
          expect(f.setTimer.mock.results[1].value).toHaveBeenCalledOnce();
          expect(f.recorder.readInteraction(query.interactionId)).toMatchObject(
            { status: "superseded" },
          );
        }
        expect(f.dbExecute).toHaveBeenCalled();
      } finally {
        f.runs.close(runKey, "stopped");
        await result;
      }
    },
  );
});

describe("承認の受け口と持ち主", () => {
  it("持ち主でない窓への answer と get は、回答待ちの ID でも無い ID でも同じ返りになる", async () => {
    const f = fixture({ realExchange: true });
    const block = protectedCall("first");
    await recordToolCall(f.recorder, f.run.runId, block);
    await f.submit({ response: { blocks: [block] } });
    const wiring = createAgentApprovalIpcWiring(f);
    const result = wiring.begin(callKey(block.id));
    const query = {
      senderId: sender.id,
      projectId: runKey.projectId,
      interactionId: "real-interaction",
    };
    const stranger = sender.id + 1;
    const { executionId, toolCallId } = callKey(block.id);
    const expectNothingFor = async (interactionId: string) => {
      const other = { ...query, senderId: stranger, interactionId };
      expect(await wiring.answer({ ...other, decision: "approved" })).toBe(
        "unknown",
      );
      expect(await wiring.get(other)).toEqual({ kind: "unavailable" });
    };
    try {
      await vi.waitFor(async () =>
        expect(await wiring.get(query)).toMatchObject({ kind: "awaiting" }),
      );
      await expectNothingFor(query.interactionId);
      await expectNothingFor("no-such-interaction");
      for (const id of [toolCallId, "no-such-call"]) {
        expect(
          await wiring.get({
            senderId: stranger,
            projectId: query.projectId,
            executionId,
            toolCallId: id,
          }),
        ).toEqual({ kind: "unavailable" });
      }
      // 持ち主の窓が別の作品で答えた時は mismatch のまま。どれも決着させない。
      expect(
        await wiring.answer({
          ...query,
          projectId: "other-project",
          decision: "approved",
        }),
      ).toBe("mismatch");
      expect(f.recorder.readInteraction(query.interactionId)).toMatchObject({
        status: "pending",
      });
      expect(await wiring.answer({ ...query, decision: "rejected" })).toBe(
        "accepted",
      );
      await expect(result).resolves.toEqual({ kind: "rejected" });
      // 閉じた後も、持ち主でない窓には同じ返り。
      await expectNothingFor(query.interactionId);
    } finally {
      f.runs.close(runKey, "stopped");
      await result;
    }
  });
});

describe("legacy approval hold in the IPC router", () => {
  function router({
    recording = "recorded",
    hold = true,
    watch = true,
  }: {
    recording?: "recorded" | "failed";
    hold?: boolean;
    watch?: boolean;
  } = {}) {
    const reply = { blocks: [{ type: "text", content: "reply" }] };
    let generation = 0;
    const provider = vi.fn(async () => {
      generation++;
      return JSON.stringify(reply);
    });
    const watchSender = vi.fn(() => {
      const captured = generation;
      return () => generation === captured;
    });
    const approvalHold = vi.fn<LegacyAgentApprovalHold>(async () => {});
    const recorder = {
      recordResponse: vi.fn(async () => recording),
      recordSubagentExecution: vi.fn(),
      resolveRun: vi.fn(),
      updateToolCall: vi.fn(),
    };
    const legacyRunRecording: LegacyRunRecording = {
      enabled: true,
      recorder,
      lifecycle: {
        ...(watch ? { watchSender } : {}),
        recorder: {
          start: vi.fn(),
          beginFinalizing: vi.fn(),
          finishFinalizing: vi.fn(),
          finishWithoutMessages: vi.fn(),
          interrupt: vi.fn(),
          beginSwitch: vi.fn(),
          recoverWorkspace: vi.fn(),
        },
        resolveStartBinding: vi.fn(),
        workspaceMatches: vi.fn(),
      },
      ...(hold ? { approvalHold } : {}),
    };
    const backend: Partial<NapiBackendLike> = {
      sendAgentMessage: provider,
      getAiSettings: async () =>
        JSON.stringify({ provider: "openai", model: "settings-model" }),
    };
    const profile: ProfileEgressGate = {
      restricted: false,
      unavailable: false,
      issueCallerIdentity: () => callerIdentity,
      assertInvoke: vi.fn(),
      assertPlaintextPublication: vi.fn(),
      allowsBackendEvent: () => true,
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
    };
    const handle = vi.mocked(ipcMain.handle);
    handle.mockClear();
    registerIpcRouter(
      backend as NapiBackendLike,
      {},
      {
        resolveApiKeyForRequest: () => "test-key",
        getApiKeyForRequest: () => null,
      },
      undefined,
      undefined,
      profile,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      legacyRunRecording,
    );
    const listener = handle.mock.calls.find(
      ([channel]) => channel === IPC.invoke,
    )?.[1];
    if (!listener) throw new Error("Missing IPC invoke listener");
    return {
      provider,
      watchSender,
      approvalHold,
      recorder,
      reply,
      invoke: () =>
        Promise.resolve(
          listener(
            { sender } as Parameters<typeof listener>[0],
            SEND_AGENT_MESSAGE,
            args,
          ),
        ),
    };
  }

  it("captures the sender before the provider and waits for the hold after successful recording", async () => {
    const f = router();
    const doneRecording = deferred<"recorded">();
    const doneHold = deferred<void>();
    f.recorder.recordResponse.mockReturnValueOnce(doneRecording.promise);
    f.approvalHold.mockReturnValueOnce(doneHold.promise);
    const returned = vi.fn();
    const pending = f.invoke().then(returned);
    await vi.waitFor(() =>
      expect(f.recorder.recordResponse).toHaveBeenCalledOnce(),
    );
    expect(f.watchSender).toHaveBeenCalledExactlyOnceWith(sender);
    expect(f.watchSender).toHaveBeenCalledBefore(f.provider);
    expect(f.approvalHold).not.toHaveBeenCalled();
    doneRecording.resolve("recorded");
    await vi.waitFor(() => expect(f.approvalHold).toHaveBeenCalledOnce());
    expect(f.approvalHold).toHaveBeenCalledWith({
      sender,
      callerIdentity,
      args,
      response: f.reply,
      model: "settings-model",
      senderIsCurrent: f.watchSender.mock.results[0].value,
    });
    expect(f.approvalHold.mock.calls[0][0].senderIsCurrent()).toBe(false);
    expect(returned).not.toHaveBeenCalled();
    doneHold.resolve(undefined);
    await pending;
    expect(returned).toHaveBeenCalledExactlyOnceWith({
      ok: true,
      value: f.reply,
    });
  });

  it.each([
    { recording: "failed" },
    { hold: false },
    { watch: false },
  ] as const)(
    "skips approval when recording or generation tracking is unavailable (%j)",
    async (options) => {
      const f = router(options);
      await expect(f.invoke()).resolves.toEqual({ ok: true, value: f.reply });
      expect(f.recorder.recordResponse).toHaveBeenCalledOnce();
      expect(f.approvalHold).not.toHaveBeenCalled();
      if ("hold" in options) expect(f.watchSender).not.toHaveBeenCalled();
    },
  );

  it("returns the provider response without holding when watchSender throws", async () => {
    const f = router();
    f.watchSender.mockImplementationOnce(() => {
      throw new Error("watch failed");
    });

    await expect(f.invoke()).resolves.toEqual({ ok: true, value: f.reply });
    expect(f.watchSender).toHaveBeenCalledExactlyOnceWith(sender);
    expect(f.provider).toHaveBeenCalledOnce();
    expect(f.recorder.recordResponse).toHaveBeenCalledOnce();
    expect(f.approvalHold).not.toHaveBeenCalled();

    // 登録が途中で投げた窓は、次の送信でも監視を頼らず、預からない。
    await expect(f.invoke()).resolves.toEqual({ ok: true, value: f.reply });
    expect(f.watchSender).toHaveBeenCalledOnce();
    expect(f.approvalHold).not.toHaveBeenCalled();
  });
});

describe("承認 grant の Native 直前の検査", () => {
  // 実の交換・対応表・router をつなぐ。旗が閉じている時は、index.ts と同じく
  // 記録に approvalHold を足さない。
  async function connect(approvalEnabled: boolean) {
    const f = fixture({ realExchange: true });
    const block = protectedCall("first");
    await recordToolCall(f.recorder, f.run.runId, block);
    const workspaceBinding = JSON.stringify({
      authorityId: "workspace",
      generation: 1,
    });
    const writer = vi.fn(async (payload: Record<string, unknown>) =>
      JSON.stringify({ changeEventUid: payload.eventUid }),
    );
    const profile = Object.assign(f.profile, {
      issueCallerIdentity: () => callerIdentity,
      assertInvoke: vi.fn(),
      assertPlaintextPublication: vi.fn(),
      allowsBackendEvent: () => true,
      assertExternalUrl: vi.fn(),
      registerMainEgressParticipant: vi.fn(),
    });
    const recorder = Object.assign(f.recorder, {
      recordResponse: vi.fn(async () => "recorded" as const),
      recordSubagentExecution: vi.fn(),
    });
    const finishWithoutMessages = vi.fn(async () =>
      recorder.readRun(f.run.runId),
    );
    const recording: LegacyRunRecording = {
      enabled: true,
      recorder,
      ...(approvalEnabled ? { approvalHold: f.hold } : {}),
      lifecycle: {
        recorder: {
          start: vi.fn(),
          beginFinalizing: vi.fn(),
          finishFinalizing: vi.fn(),
          finishWithoutMessages,
          interrupt: vi.fn(),
          beginSwitch: vi.fn(),
          recoverWorkspace: vi.fn(),
        },
        approvalRuns: f.runs,
        resolveStartBinding: vi.fn(),
        workspaceMatches: (path) => path === callerIdentity.workspaceId,
        watchSender: () => f.senderIsCurrent,
      },
    };
    const backend: Partial<NapiBackendLike> = {
      dbExecute: f.dbExecute,
      sendAgentMessage: async () => JSON.stringify({ blocks: [block] }),
      getAiSettings: async () =>
        JSON.stringify({ provider: "openai", model: "model" }),
      getNarrativeMaintenanceWorkspaceBinding: () => workspaceBinding,
      agentForeshadowCreate: writer,
    };
    const wiring = createAgentApprovalIpcWiring({
      runs: f.runs,
      waits: f.waits,
      legacyApprovalEnabled: approvalEnabled,
    });
    const register = (runRecording: LegacyRunRecording) => {
      const handle = vi.mocked(ipcMain.handle);
      handle.mockClear();
      registerIpcRouter(
        backend as NapiBackendLike,
        {},
        {
          resolveApiKeyForRequest: () => "test-key",
          getApiKeyForRequest: () => null,
        },
        undefined,
        undefined,
        profile,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        runRecording,
        undefined,
        undefined,
        wiring,
      );
      const listener = handle.mock.calls.find(
        ([channel]) => channel === IPC.invoke,
      )?.[1];
      if (!listener) throw new Error("Missing IPC invoke listener");
      return (command: string, input: unknown) =>
        Promise.resolve(
          listener(
            { sender } as Parameters<typeof listener>[0],
            command,
            input,
          ),
        );
    };
    return {
      f,
      block,
      recorder,
      writer,
      finishWithoutMessages,
      recording,
      register,
    };
  }

  it("承認の旗が閉じている間は、受け口の begin・answer・get が何も変えず、許可も出さない", async () => {
    const { f, block, recorder, writer, recording, register } =
      await connect(false);
    const invoke = register(recording);
    await expect(invoke(SEND_AGENT_MESSAGE, args)).resolves.toMatchObject({
      ok: true,
    });
    const { executionId, toolCallId } = callKey(block.id);
    const call = { executionId, toolCallId };
    const projectId = runKey.projectId;
    const before = structuredClone(recorder.readToolCall(f.run.runId, call));

    await expect(invoke(AGENT_APPROVAL_BEGIN_COMMAND, call)).resolves.toEqual({
      ok: true,
      value: { kind: "refused", reason: "unavailable" },
    });
    await expect(
      invoke(AGENT_APPROVAL_ANSWER_COMMAND, {
        projectId,
        interactionId: "real-interaction",
        decision: "approved",
      }),
    ).resolves.toEqual({ ok: true, value: "unknown" });
    for (const query of [
      { projectId, interactionId: "real-interaction" },
      { projectId, ...call },
    ]) {
      await expect(invoke(AGENT_APPROVAL_GET_COMMAND, query)).resolves.toEqual({
        ok: true,
        value: { kind: "unavailable" },
      });
    }

    expect(f.waits.size).toBe(0);
    expect(f.setTimer).not.toHaveBeenCalled();
    expect(f.onChanged).not.toHaveBeenCalled();
    expect(recorder.readToolCall(f.run.runId, call)).toEqual(before);
    expect(writer).not.toHaveBeenCalled();
  });

  async function approve() {
    const {
      f,
      block,
      recorder,
      writer,
      finishWithoutMessages,
      recording,
      register,
    } = await connect(true);
    const invoke = register(recording);
    await expect(invoke(SEND_AGENT_MESSAGE, args)).resolves.toEqual({
      ok: true,
      value: { blocks: [block] },
    });
    const { executionId, toolCallId } = callKey(block.id);
    const begun = invoke(AGENT_APPROVAL_BEGIN_COMMAND, {
      executionId,
      toolCallId,
    });
    await vi.waitFor(() =>
      expect(f.waits.get("real-interaction")).toBeDefined(),
    );
    await expect(
      invoke(AGENT_APPROVAL_ANSWER_COMMAND, {
        interactionId: "real-interaction",
        projectId: runKey.projectId,
        decision: "approved",
      }),
    ).resolves.toEqual({ ok: true, value: "accepted" });
    const response = await begun;
    const approved =
      response.ok && parseAgentApprovalBeginResult(response.value);
    if (!approved || approved.kind !== "approved")
      throw new Error(`Approval failed: ${JSON.stringify(response)}`);
    const { grant } = approved;
    const payload = {
      ...block.input,
      origin: "ai-apply",
      projectId: runKey.projectId,
      sessionId: callerIdentity.sessionId,
      requestId: agentAuthorityRequestId({
        toolName: block.name,
        projectId: runKey.projectId,
        executionId,
        toolCallId,
      }),
      toolCallId,
      executionId,
      chatMessageId: grant.chatMessageId,
      mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
      agentAuthorityCapability: grant.capability,
      foreshadowId: grant.expectedEntityId,
    };
    return {
      ...f,
      recorder,
      writer,
      write: (withLedger = true) =>
        (withLedger ? invoke : register({ enabled: false }))(
          AGENT_TOOL_COMMANDS[block.name].command,
          { payload },
        ),
      async stop() {
        vi.mocked(getWindow).mockReturnValueOnce({
          webContents: sender,
          isDestroyed: () => false,
        } as ReturnType<typeof getWindow>);
        await expect(
          invoke(AGENT_RUN_NOTIFY_COMMAND, {
            event: "closed",
            word: "author_stop",
            operationId: runKey.operationId,
            projectId: runKey.projectId,
            expectedWorkspacePath: callerIdentity.workspaceId,
          }),
        ).resolves.toEqual({ ok: true, value: { status: "recorded" } });
        expect(finishWithoutMessages).toHaveBeenCalledOnce();
      },
      key: { executionId, toolCallId },
    };
  }

  it("交換 grant の発行後に回が unrecorded なら台帳が Native の前で拒む", async () => {
    const f = await approve();
    f.recorder.resolveRun.mockReturnValue({ kind: "unrecorded" });
    await expect(f.write()).resolves.toEqual({
      ok: false,
      error: "AGENT_LEDGER_RUN_UNAVAILABLE",
    });
    expect(f.writer).not.toHaveBeenCalled();
    expect(f.recorder.readToolCall(f.run.runId, f.key)).toMatchObject({
      capabilityState: "issued",
      executionState: "pending",
    });
  });

  it.each(["Stop", "再読込", "profile 閉鎖", "期限切れ", "継続"])(
    "台帳の consumed 更新中に %s を受けたとき書込み直前に判断する",
    async (event) => {
      const f = await approve();
      let clock: { mockRestore(): void } | undefined;
      const consumed = deferred<void>();
      const resume = deferred<void>();
      const update = f.recorder.updateToolCall.bind(f.recorder);
      vi.spyOn(f.recorder, "updateToolCall").mockImplementation(
        async (...params) => {
          await update(...params);
          if (params[2].capabilityState === "consumed") {
            consumed.resolve(undefined);
            await resume.promise;
          }
        },
      );
      let dispatchesAtYield: number | undefined;
      const writing = f.write();
      try {
        await Promise.race([
          consumed.promise,
          writing.then(() => {
            throw new Error(
              "Writer settled before the consumed update was held",
            );
          }),
        ]);
        expect(f.writer).not.toHaveBeenCalled();
        if (event === "Stop") await f.stop();
        if (event === "再読込") f.senderIsCurrent.mockReturnValue(false);
        if (event === "profile 閉鎖") f.profile.restricted = true;
        if (event === "期限切れ") {
          // 受付は期限内で、台帳の更新を待つ間に承認の後の 60 秒が過ぎる。
          clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
        }
        if (event === "継続") {
          f.senderIsCurrent.mockImplementationOnce(() => {
            queueMicrotask(() => {
              dispatchesAtYield = f.writer.mock.calls.length;
            });
            return true;
          });
        }
      } finally {
        resume.resolve(undefined);
      }
      const allowed = event === "継続";
      if (allowed) {
        const result = await writing;
        if (!result.ok) throw new Error(result.error);
        expect(dispatchesAtYield).toBe(1);
      } else {
        await expect(writing).resolves.toEqual({
          ok: false,
          error: "AGENT_APPROVAL_OWNER_UNAVAILABLE",
        });
      }
      clock?.mockRestore();
      expect(f.writer).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(f.recorder.readToolCall(f.run.runId, f.key)).toMatchObject({
        capabilityState: "consumed",
        executionState: allowed ? "committed" : "failed",
      });
    },
  );

  it.each(["inactive", "throw"] as const)(
    "台帳がない経路でも承認 owner の %s を拒む",
    async (mode) => {
      const f = await approve();
      const error = "AGENT_APPROVAL_OWNER_UNAVAILABLE";
      f.senderIsCurrent.mockImplementation(() => {
        if (mode === "throw") throw new Error(error);
        return false;
      });
      await expect(f.write(false)).resolves.toEqual({ ok: false, error });
      expect(f.writer).not.toHaveBeenCalled();
    },
  );
});

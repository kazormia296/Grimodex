import { EventEmitter } from "node:events";
import { ipcMain } from "electron";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../test-fixtures/deferred.js";
import {
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_BEGIN_COMMAND,
  AGENT_APPROVAL_GET_COMMAND,
  AGENT_APPROVAL_PROTECTED_TOOL_NAMES,
  parseAgentApprovalBeginResult,
  parseAgentApprovalGetResult,
} from "../shared/agentApprovalChannel.js";
import { IPC, type NapiBackendLike } from "../shared/ipcContract.js";
import { createLegacyAgentApprovalHold } from "./agentApprovalLegacyHold.js";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import {
  createAgentApprovalChangedHandler,
  createAgentApprovalIpcWiring,
} from "./agentApprovalWiring.js";
import { FakeAgentRunApprovalPort } from "./agentRunApprovalPort.fake.js";
import type {
  AgentRunResolution,
  AgentRunState,
} from "./agentRunRecorderPort.js";
import { createProductAgentRunRecording } from "./agentRunRecordingFactory.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import {
  AGENT_TOOL_COMMANDS,
  agentAuthorityRequestId,
  recordLegacyAgentResponse,
  registerIpcRouter,
  type LegacyRunRecording,
} from "./ipc.js";
import {
  closeRegistered,
  forgetMastraRun,
  forgetReturnedMastraRun,
  isMastraRunRegistered,
  mastraTerminalTarget,
  registerMastraRun,
  rememberMastraClose,
  returnedMastraRuns,
  watchReturnedMastraRun,
} from "./mastraRunRegistry.js";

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

// Electron の試験では renderer の別名を解決しないため、承認と検査の実装だけを結ぶ。
vi.mock("../../src/application/chat/agentApprovalAvailability", () => ({
  AGENT_APPROVAL_ENABLED: true,
}));
vi.mock(
  "@/../electron/shared/agentApprovalChannel",
  () => import("../shared/agentApprovalChannel.js"),
);
vi.mock("@/lib/i18n", () => ({ default: { t: (key: string) => key } }));
vi.mock(
  "@/features/chat/components/agentApproval/agentApprovalTranslations",
  () => ({}),
);
vi.mock("@/features/chat/agent/toolWriteAuthorization", () => {
  const module = "../../src/features/chat/agent/toolWriteAuthorization.ts";
  return import(module);
});
// 見せ方の確かめは、この試験の対象ではない。送信の経路と許可だけを通す（電子の試験は @/ を解けない）。
vi.mock("@/features/ai-context/sendVisibilityGuard", () => ({
  createSendVisibilityGuard: () => ({
    begin: () => undefined,
    freeze: () => undefined,
    unchanged: () => true,
  }),
  beginVisibilityGate: (_guard: unknown, allowDispatch?: () => boolean) => ({
    allow: () => allowDispatch?.() ?? true,
    mapError: (error: unknown): never => {
      throw error;
    },
  }),
}));
vi.mock("@/features/ai-policy/policyGuard", () => ({}));
vi.mock("../../src/features/chat/agent/toolWriteInputError", () => ({}));
vi.mock("@/features/chat/agent/runAgentLoopLazy", () => ({}));
vi.mock("@/features/chat/agent/toolDefinitions", () => ({}));
vi.mock("@/features/chat/contextBuilder", () => ({}));
vi.mock("@/features/ai-usage/inputTokenDrift", () => ({}));
vi.mock("@/features/chat/agent/askUser", () => ({}));
vi.mock("@/features/chat/agent/chatAgentIrAvailability", () => ({}));
vi.mock("@/features/chat/agent/uiOperationTools", () => ({
  UI_OPERATION_TOOL_NAMES: [],
}));
vi.mock("../../src/application/chat/chatSessionAuthority", () => ({}));
vi.mock("../../src/application/chat/researchExposure", () => ({}));
vi.mock("../../src/application/chat/chatTurnPayload", () => ({}));
const approval = vi.hoisted(() => ({
  beginAgentApproval: vi.fn(),
  getAgentApproval: vi.fn(),
  onAgentApprovalChanged: vi.fn(),
}));
vi.mock("@/lib/agentApprovalApi", () => approval);

const sender = { id: 42, isDestroyed: () => false };
const interrupted: AgentRunState = {
  runId: "run",
  status: "interrupted",
  version: 1,
};
const projectId = "project";
function request(operationId: string) {
  return {
    messages: [],
    tools: [],
    chatMessageId: "message",
    auditContext: {
      expectedWorkspacePath: "/workspace",
      pathId: "chat_agent_main",
      operationId,
      projectId,
      executionId: `execution-${operationId}`,
      parentExecutionId: null,
    },
  };
}

describe("Mastra の登録と中断の確認", () => {
  it("sender と操作 ID で照合し、中断の確定までは同じ処理を共有する", async () => {
    const key = { senderId: sender.id, operationId: "shared" };
    registerMastraRun(key);
    expect(isMastraRunRegistered({ ...key, senderId: 43 })).toBe(false);
    expect(isMastraRunRegistered({ ...key, operationId: "other" })).toBe(false);
    const pending = deferred<AgentRunState>();
    const interrupt = vi.fn(() => pending.promise);
    const first = closeRegistered(key, interrupt);
    expect(closeRegistered({ ...key }, interrupt)).toBe(first);
    registerMastraRun({ ...key });
    expect(closeRegistered(key, interrupt)).toBe(first);
    expect(isMastraRunRegistered(key)).toBe(true);
    pending.resolve(interrupted);
    await expect(first).resolves.toEqual(interrupted);
    expect(isMastraRunRegistered(key)).toBe(false);
    await expect(closeRegistered(key, interrupt)).resolves.toBeUndefined();
    expect(interrupt).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "除去後に閉じ口が終了しても登録しない（例外: %s）",
    async (fail) => {
      const key = { senderId: sender.id, operationId: "closing" };
      registerMastraRun(key);
      const pending = deferred<AgentRunState>();
      const result = closeRegistered(key, () => pending.promise);
      await Promise.resolve();
      forgetMastraRun(key);
      if (fail) {
        pending.reject(new Error("busy"));
        await expect(result).rejects.toThrow("busy");
      } else {
        pending.resolve({ ...interrupted, status: "running" });
        await result;
      }
      expect(isMastraRunRegistered(key)).toBe(false);
    },
  );

  it("発火で監視を外し、再試行用の識別子だけを保つ", () => {
    const key = {
      senderId: sender.id,
      operationId: "returned",
      projectId,
      chatSessionId: "chat",
    };
    const context = { sender: new EventEmitter(), win: new EventEmitter() };
    const gone = vi.fn();
    registerMastraRun(key);
    const binding = { ...key, assistantMessageId: "assistant" };
    watchReturnedMastraRun(binding, context, gone);
    expect(context.sender.listenerCount("destroyed")).toBe(1);
    context.sender.emit("render-process-gone");
    context.win.emit("closed");
    expect(context.sender.eventNames()).toEqual([]);
    expect(context.win.eventNames()).toEqual([]);
    expect(gone).toHaveBeenCalledExactlyOnceWith({
      senderId: sender.id,
      operationId: key.operationId,
      projectId,
    });
    expect(returnedMastraRuns(key)).toStrictEqual([key]);
    forgetMastraRun(key);
    expect(returnedMastraRuns(key)).toEqual([]);
  });

  it("作業場を替えたら閉じ直し先は捨て、未確定の回の旧経路は引き続き断る", () => {
    const key = {
      senderId: sender.id,
      operationId: "pending-close",
      projectId,
      chatSessionId: "chat",
    };
    registerMastraRun(key);
    try {
      rememberMastraClose(key, {
        forcedCause: "workspace-switch",
        quitting: false,
        reason: "provider_error",
      });
      expect(returnedMastraRuns(key)).toHaveLength(1);
      forgetReturnedMastraRun(key);
      expect(returnedMastraRuns(key)).toEqual([]);
      expect(isMastraRunRegistered(key)).toBe(true);
    } finally {
      forgetMastraRun(key);
    }
  });

  it("記憶の保存に失敗した回だけ完了相当の終端を変更し、登録解除で判定を捨てる", () => {
    const key = { senderId: sender.id, operationId: "memory" };
    registerMastraRun(key, true);
    try {
      watchReturnedMastraRun(
        { ...key, projectId, chatSessionId: "chat" },
        { sender: new EventEmitter(), win: null },
        vi.fn(),
        true,
      );
      for (const target of [
        "completed",
        "limit_tokens",
        "output_truncated",
        "context_window_exceeded",
      ] as const)
        expect(mastraTerminalTarget(key, target)).toBe("record_failed");
      expect(mastraTerminalTarget(key, "user_stop")).toBe("user_stop");
      expect(mastraTerminalTarget({ ...key, senderId: 43 }, "completed")).toBe(
        "completed",
      );
    } finally {
      forgetMastraRun(key);
    }
    expect(mastraTerminalTarget(key, "completed")).toBe("completed");
  });

  it.each(["completed", "failed", "cancelled", "discarded"] as const)(
    "終端の状態 %s で登録を外す",
    async (status) => {
      const key = { senderId: sender.id, operationId: status };
      registerMastraRun(key);
      const state = { ...interrupted, status };
      await expect(closeRegistered(key, async () => state)).resolves.toBe(
        state,
      );
      expect(isMastraRunRegistered(key)).toBe(false);
    },
  );

  it("既に終端なら登録を外し、同じ例外を伝える", async () => {
    const key = { senderId: sender.id, operationId: "terminal" };
    registerMastraRun(key);
    const error = new Error("recorder: AGENT_RUN_TERMINAL");
    await expect(
      closeRegistered(key, () => Promise.reject(error)),
    ).rejects.toBe(error);
    expect(isMastraRunRegistered(key)).toBe(false);
  });

  it.each([
    "running",
    "waiting_user",
    "waiting_approval",
    "finalizing",
    "undefined",
    "AGENT_RUN_QUIESCING",
    "AGENT_RUN_NOT_FOUND",
    "exception",
  ] as const)(
    "%s の後も旧経路での追記を断り、中断を再試行できる",
    async (outcome) => {
      const key = { senderId: sender.id, operationId: outcome };
      registerMastraRun(key);
      const interrupt = vi.fn(async (): Promise<AgentRunState | undefined> => {
        switch (outcome) {
          case "undefined":
            return;
          case "exception":
          case "AGENT_RUN_QUIESCING":
          case "AGENT_RUN_NOT_FOUND":
            throw new Error(outcome);
          default:
            return { ...interrupted, status: outcome };
        }
      });
      const close = closeRegistered(key, interrupt);
      if (outcome === "exception" || outcome.startsWith("AGENT_")) {
        await expect(close).rejects.toThrow(outcome);
      } else {
        await close;
      }
      expect(isMastraRunRegistered(key)).toBe(true);
      const recorder = {
        recordResponse: vi.fn(async () => "recorded" as const),
        recordSubagentExecution: vi.fn(),
      };
      const record = () =>
        recordLegacyAgentResponse(
          recorder,
          sender.id,
          request(outcome),
          { blocks: [] },
          "model",
        );
      await expect(record()).resolves.toBe(false);
      expect(recorder.recordResponse).not.toHaveBeenCalled();
      interrupt.mockResolvedValueOnce(interrupted);
      await expect(closeRegistered(key, interrupt)).resolves.toEqual(
        interrupted,
      );
      expect(interrupt).toHaveBeenCalledTimes(2);
      expect(isMastraRunRegistered(key)).toBe(false);
      await expect(record()).resolves.toBe(true);
      expect(recorder.recordResponse).toHaveBeenCalledOnce();
    },
  );
});

const write = "create_foreshadow";
function legacyRoute(
  operationId: string,
  mode: "recorded" | "closed" | "unavailable",
  approve = false,
) {
  const args = request(operationId);
  const { executionId } = args.auditContext;
  const identity = {
    senderId: sender.id,
    workspaceId: args.auditContext.expectedWorkspacePath,
    profileId: "profile",
    callerId: "caller",
    callerEpoch: 1,
    sessionId: "session",
  };
  const profile = {
    restricted: false,
    activating: false,
    unavailable: false,
    isIssuedCallerIdentity: (value: unknown) => value === identity,
    issueCallerIdentity: () => identity,
    assertInvoke: vi.fn(),
    assertPlaintextPublication: vi.fn(),
    allowsBackendEvent: () => true,
    assertExternalUrl: vi.fn(),
    registerMainEgressParticipant: vi.fn(),
    readTrustedWorkspaceBinding: () => null,
  };
  const reply = {
    blocks: (approve ? AGENT_APPROVAL_PROTECTED_TOOL_NAMES : [write]).map(
      (name) => ({
        type: "tool_use",
        id: `call-${name}`,
        name,
        input: { title: name },
      }),
    ),
  };
  const writer = vi.fn(async (payload: Record<string, unknown>) =>
    JSON.stringify({ changeEventUid: payload.eventUid }),
  );
  const backend = {
    dbExecute: async () =>
      JSON.stringify({
        rows: [
          {
            ai_policy: JSON.stringify({
              preset: "full",
              toggles: {
                chat: true,
                bodyWrite: true,
                analysis: true,
                structureWrite: true,
                knowledgeWrite: true,
              },
            }),
          },
        ],
      }),
    sendAgentMessage: async () => JSON.stringify(reply),
    getAiSettings: async () =>
      JSON.stringify({ provider: "openai", model: "model" }),
    getNarrativeMaintenanceWorkspaceBinding: () =>
      JSON.stringify({ authorityId: "workspace", generation: 1 }),
    agentForeshadowCreate: writer,
  };
  const port = new FakeAgentRunApprovalPort();
  const runId = "run";
  port.createRunningRun(runId);
  const run: AgentRunResolution = {
    kind: "recorded",
    runId,
    isCurrent: () => true,
    transact: (op) => op(port.readRun(runId).version),
  };
  const recorder = Object.assign(port, {
    resolveRun: () => run,
    recordSubagentExecution: vi.fn(),
    recordResponse: vi.fn(async () => {
      const block = reply.blocks.find(({ name }) => name === write)!;
      await port.appendToolCalls(runId, [
        {
          toolCallId: block.id,
          name: block.name,
          canonicalArgs: block.input,
          argsDigest: agentToolInputDigest(block.name, block.input)!,
          executionId,
          chatMessageId: args.chatMessageId,
          mainOwnedProvenanceId: "",
          model: "model",
          capabilityState: "not_issued",
          executionState: "pending",
        },
      ]);
      return "recorded" as const;
    }),
  });
  const runs = createAgentApprovalRuns({
    onChanged: (event) => onChanged(event),
  });
  const waits = createAgentApprovalWaits();
  let changed: ((event: unknown) => void) | undefined;
  const onChanged = createAgentApprovalChangedHandler({
    runs,
    waits,
    send: (_, __, event) => {
      changed?.(event);
      return true;
    },
  });
  const hold = vi.fn(
    createLegacyAgentApprovalHold({
      backend,
      profile,
      recorder,
      runs,
      waits,
      newId: () => "approval",
    }),
  );
  const wiring = createAgentApprovalIpcWiring({
    runs,
    waits,
    legacyApprovalEnabled: approve,
  });
  const recording: LegacyRunRecording =
    mode === "unavailable"
      ? createProductAgentRunRecording({
          backend: null,
          profile,
          approvalRuns: runs,
        }).legacyRunRecording
      : mode === "closed"
        ? { enabled: false }
        : {
            enabled: true,
            recorder,
            ...(approve && { approvalHold: hold }),
            lifecycle: {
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
              workspaceMatches: () => true,
              watchSender: () => () => true,
            },
          };
  const handle = vi.mocked(ipcMain.handle);
  handle.mockClear();
  registerIpcRouter(
    backend as unknown as NapiBackendLike,
    {},
    { resolveApiKeyForRequest: () => "test", getApiKeyForRequest: () => null },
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
    recording,
    undefined,
    undefined,
    wiring,
  );
  const listener = handle.mock.calls.find(
    ([channel]) => channel === IPC.invoke,
  )?.[1];
  if (!listener) throw new Error("Missing IPC invoke listener");
  const invoke = async (command: string, input: unknown) => {
    const response = await listener(
      { sender } as Parameters<typeof listener>[0],
      command,
      input,
    );
    expect(response.ok).toBe(true);
    return response.value;
  };
  approval.onAgentApprovalChanged.mockImplementation((notify) => {
    changed = notify;
    return () => {
      changed = undefined;
    };
  });
  approval.beginAgentApproval
    .mockReset()
    .mockImplementation(async (input) =>
      parseAgentApprovalBeginResult(
        await invoke(AGENT_APPROVAL_BEGIN_COMMAND, input),
      ),
    );
  approval.getAgentApproval.mockImplementation(async (input) =>
    parseAgentApprovalGetResult(
      await invoke(AGENT_APPROVAL_GET_COMMAND, input),
    ),
  );
  return {
    args,
    executionId,
    reply,
    writer,
    recorder,
    hold,
    waits,
    invoke,
    send: () => invoke("send_agent_message", args),
    close: () =>
      runs.close({ senderId: sender.id, operationId, projectId }, "stopped"),
  };
}

describe("旧経路の応答と書き込みの許可", () => {
  it.each(["recorded", "unavailable", "closed"] as const)(
    "未登録の操作では従来の許可を発行する（%s）",
    async (mode) => {
      const f = legacyRoute(mode, mode);
      await expect(f.send()).resolves.toMatchObject({
        ...f.reply,
        agentAuthorityCapabilities: {
          [`call-${write}`]: {
            executionId: f.executionId,
            capability: expect.any(String),
          },
        },
      });
      expect(f.recorder.recordResponse).toHaveBeenCalledTimes(
        mode === "recorded" ? 1 : 0,
      );
    },
  );

  it.each(["AGENT_RUN_NOT_FOUND", "AGENT_RUN_QUIESCING", "exception"])(
    "中断が %s でも応答は返し、台帳の追記と許可の発行を行わない",
    async (reason) => {
      const key = { senderId: sender.id, operationId: `retry-${reason}` };
      const f = legacyRoute(key.operationId, "recorded");
      registerMastraRun(key);
      await expect(
        closeRegistered(key, async () => {
          throw new Error(reason);
        }),
      ).rejects.toThrow(reason);
      await expect(f.send()).resolves.toEqual(f.reply);
      expect(f.recorder.recordResponse).not.toHaveBeenCalled();
      await closeRegistered(key, async () => interrupted);
    },
  );

  it.each([true, false])(
    "承認を有効にした旧経路での登録照合（登録: %s）",
    async (registered) => {
      const handlers = "../../src/application/chat/chatAgentToolHandlers.ts";
      const registry = "../../src/application/chat/agentApprovalRegistry.ts";
      const { createGuardedExecuteTool } = await import(handlers);
      const { getPendingAgentApproval } = await import(registry);
      const key = {
        senderId: sender.id,
        operationId: `approval-${registered}`,
      };
      const f = legacyRoute(key.operationId, "recorded", true);
      if (registered) registerMastraRun(key);
      const conversationId = "conversation";
      const executeTool = vi.fn(async (name, toolCallId, input, grant) => {
        const payload = {
          ...input,
          origin: "ai-apply",
          projectId,
          sessionId: "session",
          requestId: agentAuthorityRequestId({
            toolName: name,
            projectId,
            executionId: f.executionId,
            toolCallId,
          }),
          toolCallId,
          executionId: f.executionId,
          chatMessageId: grant.chatMessageId,
          mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
          agentAuthorityCapability: grant.capability,
          foreshadowId: grant.expectedEntityId,
        };
        await f.invoke(AGENT_TOOL_COMMANDS[name].command, { payload });
      });
      const execute = createGuardedExecuteTool({
        executeTool,
        assertTurnAuthority: vi.fn(),
        handleAskUserTool: () => null,
        runResearchSubagent: () => null,
        beforeExecute: async () => null,
        fullyInjectedIds: new Set(),
        chatMessageId: f.args.chatMessageId,
        approval: {
          projectId,
          getConversationId: () => conversationId,
          getExecutionId: () => f.executionId,
          getSignal: () => new AbortController().signal,
        },
      });
      try {
        const response = await f.send();
        expect(response).toEqual(f.reply);
        expect(f.recorder.recordResponse).toHaveBeenCalledTimes(
          registered ? 0 : 1,
        );
        expect(f.hold).toHaveBeenCalledTimes(registered ? 0 : 1);
        if (registered) {
          expect(response.blocks).toHaveLength(14);
          for (const { name, id, input } of response.blocks) {
            approval.beginAgentApproval.mockClear();
            await expect(execute(name, id, input)).resolves.toMatchObject({
              name,
              error: expect.any(String),
            });
            expect(approval.beginAgentApproval).toHaveBeenCalledOnce();
            await expect(
              approval.beginAgentApproval.mock.results[0].value,
            ).resolves.toEqual({
              kind: "refused",
              reason: "unavailable",
            });
            expect(f.waits.size).toBe(0);
            expect(getPendingAgentApproval(conversationId)).toBeUndefined();
          }
          expect(executeTool).not.toHaveBeenCalled();
          expect(f.writer).not.toHaveBeenCalled();
        } else {
          const block = f.reply.blocks.find(({ name }) => name === write)!;
          const pending = execute(write, block.id, block.input);
          await vi.waitFor(() =>
            expect(getPendingAgentApproval(conversationId)).toEqual({
              conversationId,
              projectId,
              interactionId: "approval",
            }),
          );
          await expect(
            f.invoke(AGENT_APPROVAL_ANSWER_COMMAND, {
              interactionId: "approval",
              projectId,
              decision: "approved",
            }),
          ).resolves.toBe("accepted");
          await pending;
          expect(approval.beginAgentApproval).toHaveBeenCalledOnce();
          expect(executeTool).toHaveBeenCalledOnce();
          expect(f.writer).toHaveBeenCalledOnce();
        }
      } finally {
        f.close();
        await closeRegistered(key, async () => interrupted);
      }
    },
  );
});

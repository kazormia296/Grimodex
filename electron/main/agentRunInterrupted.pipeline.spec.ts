import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_RUN_NOTIFY_COMMAND,
  type AgentRunNotifyRequest,
} from "../shared/agentRunLifecycleWire.js";
import {
  AGENT_RUN_RESUME_COMMANDS,
  type AgentRunResumeRequests,
} from "../shared/agentRunResumeWire.js";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import type { WorkspaceRestoreLifecycleSnapshot } from "../shared/workspaceRestoreOutcome.js";
import { createAgentRunRecorder } from "./agentRunRecorder.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import { registerIpcRouter } from "./ipc.js";
import { createProfileEgressGate } from "./profileEgress.js";

const ipc = vi.hoisted(() => ({
  getWindow: vi.fn(),
  handle:
    vi.fn<
      (
        channel: string,
        handler: (
          event: { sender: unknown },
          command: string,
          args: unknown,
        ) => Promise<Envelope>,
      ) => void
    >(),
}));

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: ipc.getWindow },
  dialog: {},
  ipcMain: { handle: ipc.handle, on: vi.fn() },
}));
vi.mock("./windows.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./windows.js")>()),
  getWindow: ipc.getWindow,
}));
vi.mock("@/features/timelapse/captureChat", () => ({
  recordChatMessageAdd: vi.fn(),
  recordChatMessagesDeleteFrom: vi.fn(),
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleChatIndex: vi.fn(),
}));

type NativeBackend = NapiBackendLike &
  Parameters<typeof createAgentRunRecorder>[0]["backend"] &
  Required<
    Pick<
      NapiBackendLike,
      "openWorkspace" | "seedSampleWorkspace" | "shutdownWorkspaceLifecycle"
    >
  >;

// CI の import 検査が走る時点では addon が生成されていない。
const ADDON = path.join(
  path.resolve(__dirname, "..", ".."),
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const require = createRequire(import.meta.url);
const { Backend } = require(ADDON) as {
  Backend: new (appData: string) => NativeBackend;
};

const { interruptedStatus, interruptedContent, closeAfterPreserve } =
  AGENT_RUN_RESUME_COMMANDS;
const userMessage = {
  id: "user-message",
  content: "北門の番人について教えて。",
  createdAt: "2026-12-03T03:00:00.000Z",
};
const earlierMessage = {
  id: "earlier-message",
  content: "北門に着いた。",
  createdAt: "2026-12-03T02:59:00.000Z",
};
const operationId = "chat-turn";
const userRole = "user";
const assistantMessage = {
  id: "assistant-message",
  createdAt: "2026-12-03T03:00:00.001Z",
};

let root: string | undefined;
let backend: NativeBackend | undefined;

afterEach(async () => {
  vi.unstubAllGlobals();
  ipc.handle.mockClear();
  ipc.getWindow.mockReset();
  try {
    await backend?.shutdownWorkspaceLifecycle();
  } finally {
    if (root) await rm(root, { recursive: true, force: true });
    backend = undefined;
    root = undefined;
  }
});

async function openFixture(enabled: boolean) {
  root = await mkdtemp(
    path.join(await realpath(os.tmpdir()), "grimodex-interrupted-"),
  );
  const appData = path.join(root, "app-data");
  await mkdir(appData);
  const native = new Backend(appData);
  backend = native;
  const { path: workspacePath, projectId } = JSON.parse(
    await native.seedSampleWorkspace(
      "ja",
      '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    ),
  ) as { path: string; projectId: string };
  const gate = await createProfileEgressGate(native);
  const opened = await native.openWorkspace(workspacePath);
  const { status, lifecycle: snapshot } = JSON.parse(opened) as {
    status: string;
    lifecycle: WorkspaceRestoreLifecycleSnapshot;
  };
  expect(["ready", "migrated"]).toContain(status);
  expect(snapshot.bindingToken).toEqual(expect.any(String));
  gate.observeWorkspaceOpenResult?.(opened, workspacePath);

  const sender = { id: 7, isDestroyed: () => false, once: vi.fn() };
  ipc.getWindow.mockReturnValue({
    id: 1,
    isDestroyed: () => false,
    webContents: sender,
  });
  const runId = randomUUID();
  const recorder = createAgentRunRecorder({
    backend: native,
    isEnabled: () => enabled,
    toolInputDigest: agentToolInputDigest,
    newRunId: () => runId,
    heartbeatIntervalMs: 0,
  });
  registerIpcRouter(
    native,
    {},
    undefined,
    undefined,
    undefined,
    gate,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    enabled
      ? {
          enabled: true,
          recorder,
          lifecycle: {
            recorder,
            workspaceMatches: (expectedPath) => workspacePath === expectedPath,
            switching: {
              currentBindingToken: () => snapshot.bindingToken,
              readLifecycleSnapshot: async () => snapshot,
            },
            resolveStartBinding: async () => ({
              providerId: "fixture-provider",
              modelId: "fixture-model",
              endpointHash: "a".repeat(64),
            }),
          },
        }
      : { enabled: false },
  );
  const registration = ipc.handle.mock.calls.find(
    ([name]) => name === IPC.invoke,
  );
  if (!registration) throw new Error("grim:invoke が登録されていない");
  const [, handler] = registration;
  const invoke = (command: string, args: unknown) =>
    handler({ sender }, command, args);
  const scope = {
    projectId,
    chatSessionId: "interrupted-chat",
    expectedWorkspacePath: workspacePath,
  } satisfies AgentRunResumeRequests[typeof interruptedStatus];
  return { native, invoke, scope, runId };
}

function ok<T>(value: T) {
  return { ok: true, value };
}

async function saveUserMessage(
  invoke: Awaited<ReturnType<typeof openFixture>>["invoke"],
  chatSessionId: string,
  message = userMessage,
) {
  vi.stubGlobal("window", { grimodex: { invoke } });
  // renderer の型検査は renderer 側で行い、実行時は Vite の @ alias から読む。
  const chatApi = "@/features/chat/chatApi";
  const { addMessage } = (await import(/* @vite-ignore */ chatApi)) as {
    addMessage(
      sessionId: string,
      role: typeof userRole,
      content: string,
      extra: { id: string; createdAt: string; recordTimelapse: boolean },
    ): Promise<unknown>;
  };
  const { id, content, createdAt } = message;
  await expect(
    addMessage(chatSessionId, userRole, content, {
      id,
      createdAt,
      recordTimelapse: false,
    }),
  ).resolves.toMatchObject({
    ...message,
    sessionId: chatSessionId,
    role: userRole,
  });
}

async function saveAssistantMessage(
  invoke: Awaited<ReturnType<typeof openFixture>>["invoke"],
  chatSessionId: string,
  content: string,
  metadata?: string,
) {
  vi.stubGlobal("window", { grimodex: { invoke } });
  const chatApi = "@/features/chat/chatApi";
  const { addMessage } = (await import(/* @vite-ignore */ chatApi)) as {
    addMessage(
      sessionId: string,
      role: "assistant",
      content: string,
      extra: {
        id: string;
        createdAt: string;
        recordTimelapse: boolean;
        metadata?: string;
      },
    ): Promise<unknown>;
  };
  await expect(
    addMessage(chatSessionId, "assistant", content, {
      id: assistantMessage.id,
      createdAt: assistantMessage.createdAt,
      recordTimelapse: false,
      ...(metadata === undefined ? {} : { metadata }),
    }),
  ).resolves.toMatchObject({
    id: assistantMessage.id,
    sessionId: chatSessionId,
    role: "assistant",
    content,
  });
}

describe("実 Native と main IPC での中断回の保存と破棄", () => {
  it.each([
    {
      name: "発言が未保存なら終端せず、保存後に破棄する",
      savedBeforeInterrupt: false,
      historyCut: false,
    },
    {
      name: "発言を保存済みならそのまま破棄する",
      savedBeforeInterrupt: true,
      historyCut: false,
    },
    {
      name: "以前の発言から履歴を切断するときは起点を保存せず破棄する",
      savedBeforeInterrupt: false,
      historyCut: true,
    },
  ])("$name", async ({ savedBeforeInterrupt, historyCut }) => {
    const { native, invoke, scope, runId } = await openFixture(true);
    const { projectId, chatSessionId, expectedWorkspacePath } = scope;
    await expect(
      invoke("db_execute", {
        sql: "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
        params: [chatSessionId, projectId, "中断する会話"],
        method: "run",
      }),
    ).resolves.toEqual(ok({ rows: [] }));
    if (historyCut)
      await saveUserMessage(invoke, chatSessionId, earlierMessage);
    const notification = { projectId, expectedWorkspacePath, operationId };
    const start = {
      ...notification,
      event: "start",
      chatSessionId,
      userMessageId: userMessage.id,
      assistantMessageId: "assistant-message",
      userMessage: userMessage.content,
      w0: {
        userCreatedAt: userMessage.createdAt,
        assistantCreatedAt: "2026-12-03T03:00:00.001Z",
        turn: {
          activeSceneId: null,
          effectiveSceneId: null,
          mentionedSceneIds: [],
          mentionedCodexIds: [],
          commandInstruction: null,
        },
        limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
      },
    } satisfies AgentRunNotifyRequest;
    await expect(invoke(AGENT_RUN_NOTIFY_COMMAND, start)).resolves.toEqual(
      ok({ status: "recorded" }),
    );
    if (savedBeforeInterrupt) await saveUserMessage(invoke, chatSessionId);
    await expect(
      invoke(AGENT_RUN_NOTIFY_COMMAND, {
        ...notification,
        event: "closed",
        word: "project_switch",
      } satisfies AgentRunNotifyRequest),
    ).resolves.toEqual(ok({ status: "recorded" }));

    const version = 1;
    const target = { ...scope, runId, expectedVersion: version };
    const found = ok({
      status: "found",
      runId,
      version,
      runStatus: "interrupted",
      phase: "resumable",
      resumeKind: "before_response",
      userMessageComplete: savedBeforeInterrupt,
    });
    await expect(invoke(interruptedStatus, scope)).resolves.toMatchObject(
      found,
    );
    await expect(invoke(interruptedContent, target)).resolves.toEqual(
      ok({
        status: "found",
        next: "discard",
        scope: "user_only",
        userMessage: { ...userMessage, mentionedSceneIds: [] },
        assistantMessage: null,
      }),
    );

    const close = (historyCutMessageId?: string) =>
      invoke(closeAfterPreserve, {
        ...target,
        operationId,
        ...(historyCutMessageId === undefined ? {} : { historyCutMessageId }),
      });
    if (!savedBeforeInterrupt) {
      await expect(close()).resolves.toEqual(ok({ status: "needs_preserve" }));
      await expect(invoke(interruptedStatus, scope)).resolves.toMatchObject(
        found,
      );
      if (historyCut) {
        await expect(close(userMessage.id)).resolves.toEqual(
          ok({ status: "needs_preserve" }),
        );
      } else {
        await saveUserMessage(invoke, chatSessionId);
      }
    }
    const cut = historyCut ? earlierMessage.id : undefined;
    await expect(close(cut)).resolves.toEqual(ok({ status: "discarded" }));
    await expect(close(cut)).resolves.toEqual(ok({ status: "conflict" }));
    await expect(invoke(interruptedStatus, scope)).resolves.toEqual(
      ok({ status: "none" }),
    );
    expect(JSON.parse(await native.agentRunGetStatus({ runId }))).toMatchObject(
      {
        runId,
        status: "discarded",
        version: version + 1,
      },
    );
    const remaining = historyCut ? earlierMessage : userMessage;
    await expect(
      invoke("db_execute", {
        sql: "SELECT id, content, created_at FROM chat_messages WHERE session_id = ? AND role = 'user'",
        params: [chatSessionId],
        method: "all",
      }),
    ).resolves.toEqual(
      ok({
        rows: [
          {
            id: remaining.id,
            content: remaining.content,
            created_at: remaining.createdAt,
          },
        ],
      }),
    );
  });

  it.each([
    {
      name: "承認の満了の印がある返答は、本文があっても保存済みで破棄待ちにせず、応答前の再開にも使わない",
      content: "調べます。",
      metadata: '{"stopped":true,"stop_reason":"approval_timeout"}',
      phase: "not_resumable",
    },
    {
      name: "再開中の印がある本文なしの返答は、応答前の再開にも使わない",
      content: "",
      metadata: '{"resuming":true}',
      phase: "not_resumable",
    },
    {
      name: "印の無い本文は、今までどおり保存済みで破棄待ちにする",
      content: "調べます。",
      metadata: undefined,
      phase: "saved_pending_discard",
    },
    {
      name: "作者の Stop の印（理由なし）の本文は、保存済みで破棄待ちにする",
      content: "調べます。",
      metadata: '{"stopped":true}',
      phase: "saved_pending_discard",
    },
    {
      name: "JSON でない metadata の本文は、保存済みで破棄待ちにする",
      content: "調べます。",
      metadata: "not json",
      phase: "saved_pending_discard",
    },
  ])("$name", async ({ content, metadata, phase }) => {
    const { invoke, scope, runId } = await openFixture(true);
    const { projectId, chatSessionId, expectedWorkspacePath } = scope;
    await expect(
      invoke("db_execute", {
        sql: "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
        params: [chatSessionId, projectId, "中断する会話"],
        method: "run",
      }),
    ).resolves.toEqual(ok({ rows: [] }));
    const notification = { projectId, expectedWorkspacePath, operationId };
    await expect(
      invoke(AGENT_RUN_NOTIFY_COMMAND, {
        ...notification,
        event: "start",
        chatSessionId,
        userMessageId: userMessage.id,
        assistantMessageId: assistantMessage.id,
        userMessage: userMessage.content,
        w0: {
          userCreatedAt: userMessage.createdAt,
          assistantCreatedAt: assistantMessage.createdAt,
          turn: {
            activeSceneId: null,
            effectiveSceneId: null,
            mentionedSceneIds: [],
            mentionedCodexIds: [],
            commandInstruction: null,
          },
          limits: {
            tokenBudget: 19_200,
            maxToolCalls: 12,
            maxUserQuestions: 8,
          },
        },
      } satisfies AgentRunNotifyRequest),
    ).resolves.toEqual(ok({ status: "recorded" }));
    await saveUserMessage(invoke, chatSessionId);
    await saveAssistantMessage(invoke, chatSessionId, content, metadata);
    await expect(
      invoke(AGENT_RUN_NOTIFY_COMMAND, {
        ...notification,
        event: "closed",
        word: "project_switch",
      } satisfies AgentRunNotifyRequest),
    ).resolves.toEqual(ok({ status: "recorded" }));

    await expect(invoke(interruptedStatus, scope)).resolves.toMatchObject(
      ok({
        status: "found",
        runId,
        version: 1,
        runStatus: "interrupted",
        phase,
        resumable: phase === "resumable",
        resumeKind: phase === "resumable" ? "before_response" : null,
        savedPendingDiscard: phase === "saved_pending_discard",
        userMessageComplete: true,
      }),
    );
  });

  it("記録の旗を閉じると中断回の3つの IPC が not_recording を返す", async () => {
    const { invoke, scope, runId } = await openFixture(false);
    const target = { ...scope, runId, expectedVersion: 1 };
    for (const [command, request] of [
      [interruptedStatus, scope],
      [interruptedContent, target],
      [closeAfterPreserve, { ...target, operationId }],
    ] as const) {
      await expect(invoke(command, request)).resolves.toEqual(
        ok({ status: "not_recording" }),
      );
    }
  });
});

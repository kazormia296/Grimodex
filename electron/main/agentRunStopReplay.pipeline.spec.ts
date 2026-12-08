import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  AGENT_RUN_NOTIFY_COMMAND,
  type AgentRunNotifyRequest,
} from "../shared/agentRunLifecycleWire.js";
import {
  AGENT_RUN_RESUME_COMMANDS,
  isAgentRunResumeResponse,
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
import { registerEventBus } from "./events.js";
import { registerIpcRouter } from "./ipc.js";
import { activateThroughMain } from "./profileActivation.test.support.js";
import {
  createProfileEgressGate,
  D2A_EGRESS_DENIED_MARKER,
} from "./profileEgress.js";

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
  BrowserWindow: { fromWebContents: ipc.getWindow, getAllWindows: () => [] },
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

type RecorderDeps = Parameters<typeof createAgentRunRecorder>[0];
type NativeBackend = NapiBackendLike &
  RecorderDeps["backend"] &
  Required<
    Pick<
      NapiBackendLike,
      | "openWorkspace"
      | "seedSampleWorkspace"
      | "shutdownWorkspaceLifecycle"
      | "agentRunReadTurnPersistence"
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
const stoppedAssistant = {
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

async function openFixture(withProfileActivation: boolean) {
  root = await mkdtemp(
    path.join(await realpath(os.tmpdir()), "grimodex-stop-replay-"),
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
  if (withProfileActivation) registerEventBus(native, undefined, gate);
  const opened = await native.openWorkspace(workspacePath);
  const { status, lifecycle: snapshot } = JSON.parse(opened) as {
    status: string;
    lifecycle: WorkspaceRestoreLifecycleSnapshot;
  };
  expect(["ready", "migrated"]).toContain(status);
  expect(snapshot.bindingToken).toEqual(expect.any(String));
  gate.observeWorkspaceOpenResult?.(opened, workspacePath);

  const createSender = (id: number) => ({
    id,
    isDestroyed: () => false,
    once: vi.fn(),
  });
  let sender = createSender(7);
  ipc.getWindow.mockReturnValue({
    id: 1,
    isDestroyed: () => false,
    get webContents() {
      return sender;
    },
  });
  const runId = randomUUID();
  const recorder = createAgentRunRecorder({
    backend: native,
    isEnabled: () => true,
    toolInputDigest: agentToolInputDigest,
    newRunId: () => runId,
    heartbeatIntervalMs: 0,
    readTurnPersistence: async (key) =>
      JSON.parse(await native.agentRunReadTurnPersistence(key)),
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
    {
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
    },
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
    chatSessionId: "stop-replay-chat",
    expectedWorkspacePath: workspacePath,
  } satisfies AgentRunResumeRequests[typeof interruptedStatus];

  async function loseRenderer() {
    expect(await recorder.interruptSender(sender.id, "renderer_lost")).toEqual([
      runId,
    ]);
    sender = createSender(8);
  }

  vi.stubGlobal("window", { grimodex: { invoke } });
  // renderer の型検査は renderer 側で行い、実行時は Vite の @ alias から読む。
  const chatApi = "@/features/chat/chatApi";
  const { addMessage } = (await import(/* @vite-ignore */ chatApi)) as {
    addMessage(
      sessionId: string,
      role: "user" | "assistant",
      content: string,
      extra: {
        id: string;
        createdAt: string;
        recordTimelapse: boolean;
        metadata?: string;
        replaceReservedAssistant?: boolean;
        requireReservedAssistantCreatedAt?: boolean;
        replacePartialAssistant?: boolean;
      },
    ): Promise<unknown>;
  };
  async function activate() {
    expect(await activateThroughMain(native, gate)).toEqual({
      status: "activated",
    });
    expect(gate.statusView()).toEqual({ state: "restricted" });
  }

  return { native, invoke, addMessage, loseRenderer, activate, scope, runId };
}

function ok<T>(value: T) {
  return { ok: true, value };
}

it.each([
  { label: "予約行がない場合", reserved: false, restrictProfile: false },
  { label: "予約行が先にある場合", reserved: true, restrictProfile: false },
  {
    label: "保存の流し直し待ちになってからプロファイルを制限した場合",
    reserved: false,
    restrictProfile: true,
  },
])(
  "実 Native と Main IPC で停止の流し直しを確かめる（$label）",
  async ({ reserved, restrictProfile }) => {
    const { native, invoke, addMessage, loseRenderer, activate, scope, runId } =
      await openFixture(restrictProfile);
    const { projectId, chatSessionId, expectedWorkspacePath } = scope;
    await expect(
      invoke("db_execute", {
        sql: "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
        params: [chatSessionId, projectId, "停止する会話"],
        method: "run",
      }),
    ).resolves.toEqual(ok({ rows: [] }));

    const operationId = "chat-turn";
    const notification = { projectId, expectedWorkspacePath, operationId };
    const notify = (request: AgentRunNotifyRequest) =>
      expect(invoke(AGENT_RUN_NOTIFY_COMMAND, request)).resolves.toEqual(
        ok({ status: "recorded" }),
      );
    await notify({
      ...notification,
      event: "start",
      chatSessionId,
      userMessageId: userMessage.id,
      assistantMessageId: stoppedAssistant.id,
      userMessage: userMessage.content,
      w0: {
        userCreatedAt: userMessage.createdAt,
        assistantCreatedAt: stoppedAssistant.createdAt,
        turn: {
          activeSceneId: null,
          effectiveSceneId: null,
          mentionedSceneIds: [],
          mentionedCodexIds: [],
          commandInstruction: null,
        },
        limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
      },
    });
    if (reserved) {
      await addMessage(chatSessionId, "assistant", "", {
        ...stoppedAssistant,
        recordTimelapse: false,
      });
    }
    // 保存の直前に finalizing を通知し、finalized が届く前に renderer が落ちる。
    await notify({
      ...notification,
      event: "finalizing",
      word: "author_stop",
      assistantMessageId: stoppedAssistant.id,
    });
    await loseRenderer();

    const version = 1;
    const target = { ...scope, runId, expectedVersion: version };
    const statusBefore = await invoke(interruptedStatus, scope);
    expect(statusBefore).toMatchObject(
      ok({
        status: "found",
        runId,
        version,
        runStatus: "finalizing",
        phase: "waiting_for_save_replay",
        userMessageComplete: false,
      }),
    );
    if (restrictProfile) await activate();

    const response = await invoke(interruptedContent, target);
    expect(response).toEqual(
      ok({
        status: "found",
        next: "finish_replay",
        scope: "user_only",
        userMessage: { ...userMessage, mentionedSceneIds: [] },
        assistantMessage: null,
        stoppedAssistant,
      }),
    );
    const plan = response.ok ? response.value : null;
    if (
      !isAgentRunResumeResponse(interruptedContent, plan) ||
      plan.status !== "found" ||
      plan.next !== "finish_replay" ||
      plan.scope !== "user_only"
    ) {
      throw new Error("停止の保存計画を取得できなかった");
    }
    const { id, content, createdAt } = plan.userMessage;
    const saveUser = () =>
      addMessage(chatSessionId, "user", content, {
        id,
        createdAt,
        recordTimelapse: false,
      });
    const close = () =>
      invoke(closeAfterPreserve, { ...target, operationId: randomUUID() });
    const readMessages = () =>
      invoke("db_execute", {
        sql: "SELECT id, role, content, metadata, created_at FROM chat_messages WHERE session_id = ? ORDER BY created_at, id",
        params: [chatSessionId],
        method: "all",
      });

    if (restrictProfile) {
      // chat_messages は制限中も読めるため、汎用 SQL の書き込み拒否を行の再読取で確かめる。
      await expect(readMessages()).resolves.toEqual(ok({ rows: [] }));
      await expect(saveUser()).rejects.toHaveProperty(
        "cause.message",
        expect.stringContaining(D2A_EGRESS_DENIED_MARKER),
      );
      await expect(close()).resolves.toEqual(ok({ status: "needs_preserve" }));
      await expect(invoke(interruptedStatus, scope)).resolves.toEqual(
        statusBefore,
      );
      await expect(readMessages()).resolves.toEqual(ok({ rows: [] }));
      return;
    }

    await saveUser();
    await addMessage(chatSessionId, "assistant", "", {
      ...plan.stoppedAssistant,
      metadata: '{"stopped":true}',
      recordTimelapse: false,
      replaceReservedAssistant: true,
    });

    await expect(close()).resolves.toEqual(ok({ status: "finished" }));
    await expect(invoke(interruptedStatus, scope)).resolves.toEqual(
      ok({ status: "none" }),
    );
    expect(JSON.parse(await native.agentRunGetStatus({ runId }))).toMatchObject(
      {
        runId,
        status: "cancelled",
        terminalReason: "user_stop",
        version: version + 1,
      },
    );
    await expect(readMessages()).resolves.toEqual(
      ok({
        rows: [
          {
            id: userMessage.id,
            role: "user",
            content: userMessage.content,
            metadata: null,
            created_at: userMessage.createdAt,
          },
          {
            id: stoppedAssistant.id,
            role: "assistant",
            content: "",
            metadata: '{"stopped":true}',
            created_at: stoppedAssistant.createdAt,
          },
        ],
      }),
    );
  },
);

// 生成 SQL の条件（json_valid・json_extract）が、製品の db_execute の検査と SQLite を通ることを確かめる。
it("実 Native で、再開の確定は部分保存の行だけを置き換える", async () => {
  const { invoke, addMessage, scope } = await openFixture(false);
  const { projectId, chatSessionId, expectedWorkspacePath } = scope;
  await expect(
    invoke("db_execute", {
      sql: "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
      params: [chatSessionId, projectId, "再開する会話"],
      method: "run",
    }),
  ).resolves.toEqual(ok({ rows: [] }));
  const typedWrites = "@/features/chat/chatTypedWrites";
  const { recordMessageResumeMark } = (await import(
    /* @vite-ignore */ typedWrites
  )) as {
    recordMessageResumeMark(
      scope: {
        expectedWorkspacePath: string;
        projectId: string;
        sessionId: string;
      },
      messageId: string,
      kind: "beginResume",
    ): Promise<{ updated: number }>;
  };
  const createdAt = "2026-12-07T03:00:00.000Z";
  const rows = [
    {
      id: "a-timeout",
      metadata: '{"stopped":true,"stop_reason":"approval_timeout"}',
    },
    {
      id: "b-resuming",
      metadata: '{"stopped":true,"stop_reason":"approval_timeout"}',
      beginResume: true,
    },
    { id: "c-complete", metadata: '{"tool_calls":[]}', kept: true },
    { id: "d-broken", metadata: '{"resuming":true', kept: true },
  ];
  for (const { id, metadata, beginResume, kept } of rows) {
    const options = { id, createdAt, recordTimelapse: false };
    await addMessage(chatSessionId, "assistant", "途中の本文", {
      ...options,
      metadata,
    });
    if (beginResume) {
      // Native が書き換えた形の印も、確定の条件が部分保存と読めること。
      await expect(
        recordMessageResumeMark(
          { expectedWorkspacePath, projectId, sessionId: chatSessionId },
          id,
          "beginResume",
        ),
      ).resolves.toEqual({ updated: 1 });
    }
    const finalize = addMessage(chatSessionId, "assistant", "確定した本文", {
      ...options,
      metadata: '{"tool_calls":[]}',
      replaceReservedAssistant: true,
      requireReservedAssistantCreatedAt: true,
      replacePartialAssistant: true,
    });
    if (kept) await expect(finalize).rejects.toThrow(/collision/);
    else await finalize;
  }
  await expect(
    invoke("db_execute", {
      sql: "SELECT id, content, metadata FROM chat_messages WHERE session_id = ? ORDER BY id",
      params: [chatSessionId],
      method: "all",
    }),
  ).resolves.toEqual(
    ok({
      rows: rows.map(({ id, metadata, kept }) => ({
        id,
        content: kept ? "途中の本文" : "確定した本文",
        metadata: kept ? metadata : '{"tool_calls":[]}',
      })),
    }),
  );
});

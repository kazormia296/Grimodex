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
  type AgentRunInterruptedStatus,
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
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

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
vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  AGENT_RUN_NOTIFY_ENABLED: true,
}));
vi.mock("@/features/timelapse/captureChat", () => ({
  reserveChatMessageAdds: () => ({ commit: vi.fn(), discard: vi.fn() }),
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
  return { native, invoke, scope, runId, recorder, sender };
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

async function startRun(historyCut = false) {
  const fixture = await openFixture(true);
  const { scope, invoke } = fixture;
  const { projectId, chatSessionId, expectedWorkspacePath } = scope;
  await expect(
    invoke("db_execute", {
      sql: "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
      params: [chatSessionId, projectId, "中断する会話"],
      method: "run",
    }),
  ).resolves.toEqual(ok({ rows: [] }));
  if (historyCut) await saveUserMessage(invoke, chatSessionId, earlierMessage);
  const notification = { projectId, expectedWorkspacePath, operationId };
  const start = {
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
      limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
    },
  } satisfies AgentRunNotifyRequest;
  await expect(invoke(AGENT_RUN_NOTIFY_COMMAND, start)).resolves.toEqual(
    ok({ status: "recorded" }),
  );
  return { ...fixture, notification };
}

describe("実 Native と main IPC での中断回の保存と破棄", () => {
  const invalidateCheckpoint = `UPDATE agent_runs SET checkpoint=CASE WHEN ?
    THEN json_set(checkpoint,'$.origin.user.id','other') ELSE checkpoint || '!' END,
    execution_owner=? WHERE run_id=? AND route='legacy'`;

  // 途中の返答だけを消すこと。完成した返答は会話に残す。
  it.each([
    { name: "完成した返答を残す", content: "保存済みの返答", keep: true },
    {
      name: "再開中の返答を削除する",
      content: "途中の返答",
      metadata: '{"resuming":true}',
    },
    {
      name: "承認待ちの返答を削除する",
      content: "途中の返答",
      metadata: '{"stop_reason":"approval_timeout"}',
    },
    { name: "空の返答を削除する", content: "" },
    {
      name: "起点が不正でも完成した返答を残す",
      content: "保存済みの返答",
      keep: true,
      invalidOrigin: true,
    },
  ])(
    "控えが不正なら依頼文を残し、$name",
    async ({ content, metadata, keep, invalidOrigin }) => {
      const { invoke, scope, recorder, runId, notification } = await startRun();
      await saveUserMessage(invoke, scope.chatSessionId);
      await saveAssistantMessage(
        invoke,
        scope.chatSessionId,
        content,
        metadata,
      );
      await expect(
        invoke(AGENT_RUN_NOTIFY_COMMAND, {
          ...notification,
          event: "closed",
          word: "project_switch",
        } satisfies AgentRunNotifyRequest),
      ).resolves.toEqual(ok({ status: "recorded" }));
      recorder.forgetAll();
      const db = await openSqliteInChildProcess(
        path.join(scope.expectedWorkspacePath, "grimodex.db"),
      );
      try {
        const changed = await db
          .prepare(invalidateCheckpoint)
          .run(invalidOrigin ? 1 : 0, randomUUID(), runId);
        expect(changed.changes).toBe(1);
        await expect(invoke(interruptedStatus, scope)).resolves.toMatchObject(
          ok({
            status: "found",
            canDiscardUnreadable: true,
            userMessageComplete: true,
          }),
        );
        const response = await invoke(closeAfterPreserve, {
          ...scope,
          runId,
          expectedVersion: 1,
          operationId,
        });
        expect(response).toEqual(ok({ status: "discarded_unreadable" }));
        expect(JSON.stringify(response)).not.toContain(userMessage.content);
        if (content) expect(JSON.stringify(response)).not.toContain(content);
        expect(
          await db
            .prepare(
              "SELECT id, content FROM chat_messages WHERE session_id=? ORDER BY created_at",
            )
            .all(scope.chatSessionId),
        ).toEqual([
          { id: userMessage.id, content: userMessage.content },
          ...(keep ? [{ id: assistantMessage.id, content }] : []),
        ]);
      } finally {
        await db.close();
      }
    },
  );

  it.each(["未保存", "読取失敗", "未保存で起点が不正"])(
    "控えが壊れ依頼文が%sなら控えと会話をそのまま保つ",
    async (kind) => {
      const { invoke, scope, recorder, runId, notification, native } =
        await startRun(true);
      if (kind === "読取失敗")
        await saveUserMessage(invoke, scope.chatSessionId);
      const partial = "途中の返答";
      await saveAssistantMessage(invoke, scope.chatSessionId, partial);
      await expect(
        invoke(AGENT_RUN_NOTIFY_COMMAND, {
          ...notification,
          event: "closed",
          word: "project_switch",
        } satisfies AgentRunNotifyRequest),
      ).resolves.toEqual(ok({ status: "recorded" }));
      recorder.forgetAll();
      const db = await openSqliteInChildProcess(
        path.join(scope.expectedWorkspacePath, "grimodex.db"),
      );
      try {
        await db
          .prepare(invalidateCheckpoint)
          .run(kind === "未保存で起点が不正" ? 1 : 0, randomUUID(), runId);
        const runs = () =>
          db
            .prepare(
              "SELECT status, version, checkpoint FROM agent_runs WHERE run_id=?",
            )
            .all(runId);
        const messages = () =>
          db
            .prepare(
              "SELECT id, content FROM chat_messages WHERE session_id=? ORDER BY created_at",
            )
            .all(scope.chatSessionId);
        const before = await runs();
        expect(before).toEqual([
          {
            status: "interrupted",
            version: 1,
            checkpoint: expect.stringContaining(userMessage.content),
          },
        ]);
        const rows = await messages();
        expect(rows).toEqual([
          { id: earlierMessage.id, content: earlierMessage.content },
          ...(kind === "読取失敗"
            ? [{ id: userMessage.id, content: userMessage.content }]
            : []),
          { id: assistantMessage.id, content: partial },
        ]);
        if (kind === "読取失敗")
          vi.spyOn(native, "agentRunReadTurnPersistence").mockRejectedValue(
            new Error("read failed"),
          );
        await expect(invoke(interruptedStatus, scope)).resolves.toEqual(
          ok({ status: "unavailable", runId, version: 1 }),
        );
        await expect(
          invoke(closeAfterPreserve, {
            ...scope,
            runId,
            expectedVersion: 1,
            operationId,
          }),
        ).resolves.toEqual(ok({ status: "unavailable" }));
        expect(await runs()).toEqual(before);
        expect(await messages()).toEqual(rows);
      } finally {
        await db.close();
      }
    },
  );

  it.each(["道具の途中", "質問待ち"])(
    "%s で中断した応答を会話に残して途中経過を消す",
    async (kind) => {
      const { native, recorder, scope, runId, sender, invoke, notification } =
        await startRun();
      const turn = {
        senderId: sender.id,
        operationId,
        projectId: scope.projectId,
      };
      const question = kind === "質問待ち";
      const content = "調べたところ、";
      await expect(
        recorder.recordCheckpointCut(turn, {
          kind: "injection",
          items: [],
          unrecorded: false,
        }),
      ).resolves.toBe("recorded");
      await expect(
        recorder.recordResponse({
          ...turn,
          executionId: "response",
          chatMessageId: assistantMessage.id,
          model: "model",
          responseBlocks: [
            { type: "thinking", thinking: "思考の目印" },
            { type: "text", content },
          ],
          toolUses: [
            {
              id: "call",
              name: question ? "ask_user" : "get_scene",
              input: { text: "引数の目印" },
            },
          ],
        }),
      ).resolves.toBe("recorded");
      if (question) {
        await expect(
          recorder.recordCheckpointCut(turn, {
            kind: "question",
            toolUseId: "call",
            spec: {
              questions: [
                {
                  question: "質問の目印",
                  kind: "text",
                  options: [],
                  allowFreeText: true,
                },
              ],
            },
          }),
        ).resolves.toBe("recorded");
        const executionId = "response";
        const resolution = recorder.resolveRun({ ...turn, executionId });
        if (resolution.kind !== "recorded")
          throw new Error("質問の回がありません");
        const state = JSON.parse(
          await native.agentRunReadResumeState!({ runId }),
        );
        expect(state.checkpoint.phase).toBe("question");
        const waiting = await resolution.transact(async (expectedVersion) =>
          JSON.parse(
            await native.agentRunOpenQuestion!({
              runId,
              expectedVersion,
              executionId,
              interactionId: "question",
              toolCallId: "call",
              argsDigest: state.ledger[0].argsDigest,
              request: "質問の目印",
            }),
          ),
        );
        expect(waiting.status).toBe("waiting_user");
      } else await saveAssistantMessage(invoke, scope.chatSessionId, "");
      await expect(
        invoke(AGENT_RUN_NOTIFY_COMMAND, {
          ...notification,
          event: "closed",
          word: "project_switch",
        } satisfies AgentRunNotifyRequest),
      ).resolves.toEqual(ok({ status: "recorded" }));
      const status = await invoke(interruptedStatus, scope);
      if (!status.ok) throw new Error("状態を読み込めません");
      const run = status.value as AgentRunInterruptedStatus;
      expect(run).toMatchObject({
        status: "found",
        runId,
        runStatus: "interrupted",
        waitingFor: question ? "user_question" : null,
      });
      await expect(
        invoke(interruptedContent, {
          ...scope,
          runId,
          expectedVersion: run.version,
        }),
      ).resolves.toEqual(
        ok({
          status: "found",
          next: "discard",
          scope: "user_and_assistant",
          userMessage: { ...userMessage, mentionedSceneIds: [] },
          assistantMessage: { ...assistantMessage, content },
        }),
      );
      vi.stubGlobal("window", { grimodex: { shell: "electron", invoke } });
      const module = "@/application/chat/agentRunPreservation";
      const { preserveInterruptedRun } = await import(
        /* @vite-ignore */ module
      );
      await expect(
        preserveInterruptedRun({
          request: scope,
          run,
          confirmed: true,
          confirmedScope: "user_and_assistant",
          canWrite: () => true,
          canConfirmSavedUser: () => true,
          refresh: async () => "none",
          showMessages: vi.fn(),
        }),
      ).resolves.toBe(true);
      await expect(
        invoke("db_execute", {
          sql: "SELECT id, role, content, metadata, created_at FROM chat_messages WHERE session_id = ? ORDER BY created_at",
          params: [scope.chatSessionId],
          method: "all",
        }),
      ).resolves.toEqual(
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
              id: assistantMessage.id,
              role: "assistant",
              content,
              metadata: '{"stopped":true}',
              created_at: assistantMessage.createdAt,
            },
          ],
        }),
      );
      expect(
        JSON.parse(await native.agentRunGetRunView!({ runId })),
      ).toMatchObject({ status: "discarded", checkpointBytes: 0 });
    },
  );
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
    const { native, invoke, scope, runId, notification } =
      await startRun(historyCut);
    const { chatSessionId } = scope;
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
    const { invoke, scope, runId, notification } = await startRun();
    const { chatSessionId } = scope;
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

  it("保存した依頼文は確認後も会話に残る", async () => {
    const { invoke, scope, runId, notification } = await startRun();
    const { chatSessionId } = scope;
    await saveUserMessage(invoke, chatSessionId);
    await saveAssistantMessage(invoke, chatSessionId, "調べます。");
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
        phase: "saved_pending_discard",
        userMessageComplete: true,
      }),
    );
    await expect(
      invoke(closeAfterPreserve, {
        ...scope,
        runId,
        expectedVersion: 1,
        operationId,
      }),
    ).resolves.toEqual(ok({ status: "discarded" }));
    await expect(
      invoke("db_execute", {
        sql: "SELECT id, content FROM chat_messages WHERE id = ?",
        params: [userMessage.id],
        method: "all",
      }),
    ).resolves.toEqual(
      ok({ rows: [{ id: userMessage.id, content: userMessage.content }] }),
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

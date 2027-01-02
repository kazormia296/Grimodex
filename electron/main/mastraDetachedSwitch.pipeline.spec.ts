// @vitest-environment happy-dom
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type {
  AgentApprovalChangedEvent,
  AgentApprovalGetResult,
} from "../shared/agentApprovalWire.js";
import { bindCanonicalAuthorityContext } from "../shared/ipcContract.js";
import { chatPipeline } from "./mastraChatPipeline.testSupport.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

vi.mock("@/application/chat/mastraAgentTurnProductGate", () => ({
  MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN: true,
}));
vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  AGENT_RUN_NOTIFY_ENABLED: true,
}));
vi.mock("@/features/semantic-search/scheduler", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  scheduleChatIndex: vi.fn(),
}));
vi.mock("@/features/chat/contextBuilder", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  ensureTokenizer: async () => {},
}));
vi.mock("@/features/chat/chatApi", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  generateSessionTitle: async () => null,
}));

const projectId = "default-project";
const sceneId = "scene";
const text = "残りの手順を確認しました。";
const backup = "grimodex-before-chat.db";
const wait = { timeout: 30_000 };

type Decision = false | (() => boolean);
type Confirmation = {
  useChatStopConfirmStore: {
    getState(): { request: { kind: string; answer(ok: boolean): void } | null };
  };
  confirmStopActiveTurn(
    kind: "restore",
    cause: "workspace_switch",
  ): true | Promise<Decision>;
  canProceedAfterChatStop(decision: Decision): boolean;
};
type Store<T> = {
  getState(): T;
  setState(patch: Record<string, unknown>): void;
};
interface Modules {
  "@/features/workspace/store": {
    useWorkspaceStore: Store<{
      activeWorkspacePath: string;
      error: string | null;
      openWorkspace(path: string): Promise<string>;
    }>;
  };
  "@/features/project/api": {
    updateProject(id: string, data: { aiPolicy: string }): Promise<unknown>;
  };
  "@/features/tree/api": {
    createNode(data: Record<string, string>): Promise<unknown>;
  };
  "@/features/chat/store": {
    useAiSettingsStore: Store<unknown>;
    DEFAULT_AI_SETTINGS: object;
  };
  "@/features/chat/agent/toolDefinitions": {
    snapshotAgentTools(): { name: string }[];
  };
  "@/features/chat/chatApi": {
    createSession(
      project: string,
      title: string,
      scene: string,
    ): Promise<{ id: string }>;
  };
  "@/features/chat/chatStore": {
    useChatStore: Store<{
      isStreaming: boolean;
      error: string | null;
      loadSessions(scene: string): Promise<void>;
      selectSession(id: string): Promise<void>;
      sendMessage(text: string): Promise<void>;
    }>;
  };
  "@/application/chat/chatContextPreparation": {
    registerChatContextPreparation(composition: unknown): void;
  };
  "@/application/composition/chatContextPreparationComposition": {
    chatContextPreparationComposition: unknown;
  };
  "@/application/lifecycle/chatStopConfirm": Confirmation;
  "@/features/settings/backupRestoreAuthority": {
    restoreBackupWithWorkspaceAuthority(file: string): Promise<void>;
  };
  "@/lib/agentApprovalApi": {
    onAgentApprovalChanged(
      handler: (event: AgentApprovalChangedEvent) => void,
    ): () => void;
    getAgentApproval(
      event: AgentApprovalChangedEvent,
    ): Promise<AgentApprovalGetResult>;
    answerAgentApproval(
      event: AgentApprovalChangedEvent & { decision: "approved" },
    ): Promise<string>;
  };
}
// Electron の型検査に DOM 側のソースを取り込まない。
function renderer<K extends keyof Modules>(name: K): Promise<Modules[K]> {
  return import(/* @vite-ignore */ name);
}

async function pendingTurn(withBackup = false) {
  const h = await chatPipeline();
  const source = path.join(h.root, "source");
  const other = path.join(h.root, "other");
  const { useWorkspaceStore } = await renderer("@/features/workspace/store");
  const workspace = useWorkspaceStore.getState;
  const open = async (dir: string) => {
    const result = await workspace().openWorkspace(dir);
    if (result === "failed")
      throw new Error(workspace().error ?? "open failed");
    return result;
  };
  expect(await open(source)).toBe("opened");
  const { updateProject } = await renderer("@/features/project/api");
  await updateProject(projectId, {
    aiPolicy: JSON.stringify({
      preset: "full",
      toggles: {
        chat: true,
        bodyWrite: true,
        analysis: true,
        structureWrite: true,
        knowledgeWrite: true,
      },
    }),
  });
  const { createNode } = await renderer("@/features/tree/api");
  await createNode({
    id: sceneId,
    projectId,
    nodeType: "scene",
    title: "場面",
    sortOrder: "a0",
  });
  expect(await open(other)).toBe("opened");
  expect(await open(source)).toBe("opened");
  const { registerChatContextPreparation } = await renderer(
    "@/application/chat/chatContextPreparation",
  );
  const { chatContextPreparationComposition } = await renderer(
    "@/application/composition/chatContextPreparationComposition",
  );
  registerChatContextPreparation(chatContextPreparationComposition);
  const { useAiSettingsStore, DEFAULT_AI_SETTINGS } = await renderer(
    "@/features/chat/store",
  );
  const { useChatStore } = await renderer("@/features/chat/chatStore");
  const { createSession } = await renderer("@/features/chat/chatApi");
  const { id: chatSessionId } = await createSession(projectId, "手順", sceneId);
  const chat = useChatStore.getState;
  async function select() {
    useAiSettingsStore.setState({
      settings: { ...DEFAULT_AI_SETTINGS, ...h.settings },
      chatModelOverride: null,
    });
    useChatStore.setState({
      activeProjectId: projectId,
      activeSceneId: sceneId,
      chatScope: "scene",
      scopeAnchorId: null,
      agentMode: true,
      ragEnabled: false,
    });
    await chat().loadSessions(sceneId);
    await chat().selectSession(chatSessionId);
    // 既定の一覧には Main の対象外の run_research もある。この会話で使う二つに絞る。
    const { snapshotAgentTools } = await renderer(
      "@/features/chat/agent/toolDefinitions",
    );
    useChatStore.setState({
      sessionAgentToolsSnapshot: snapshotAgentTools().filter(
        ({ name }) => name === "get_event_detail" || name === "delete_event",
      ),
    });
  }
  await select();
  const work = (operation: object) =>
    h.backend.sessionWorkMain!({ projectId, chatSessionId, ...operation });
  await work({
    op: "update_plan_agent",
    update: {
      kind: "add_tasks",
      planId: "plan",
      tasks: [
        { taskId: "delete", title: "削除", expectsWrite: true },
        { taskId: "check", title: "確認", expectsWrite: false },
      ],
    },
  });
  await work({
    op: "set_task_status_agent",
    taskId: "delete",
    expectedTaskVersion: 0,
    status: "in_progress",
  });
  const eventId = randomUUID();
  await h.backend.agentEventCreate({
    ...bindCanonicalAuthorityContext(
      {
        projectId,
        requestId: randomUUID(),
        sessionId: "writer",
        executionId: randomUUID(),
        mainOwnedProvenanceId: randomUUID(),
      },
      "interactive-agent-command",
    ),
    eventId,
    title: "出来事",
    startTime: 0,
  });
  // 切替の後にも元の会話を読む。復元中に DB の接続を残さない。
  const dbPath = path.join(source, "grimodex.db");
  if (withBackup) {
    const dir = path.join(source, "backups");
    mkdirSync(dir, { recursive: true });
    const db = await openSqliteInChildProcess(dbPath);
    try {
      await db.prepare("VACUUM INTO ?").run(path.join(dir, backup));
    } finally {
      await db.close();
    }
  }
  async function saved() {
    const db = await openSqliteInChildProcess(dbPath, { readOnly: true });
    try {
      const event = await db
        .prepare("SELECT id FROM events WHERE project_id=? AND id=?")
        .get(projectId, eventId);
      const messages = await db
        .prepare("SELECT role,content FROM chat_messages WHERE session_id=?")
        .all(chatSessionId);
      return { event: !!event, messages };
    } finally {
      await db.close();
    }
  }
  const api = await renderer("@/lib/agentApprovalApi");
  const notice = vi.fn<(event: AgentApprovalChangedEvent) => void>();
  onTestFinished(api.onAgentApprovalChanged(notice));
  const tool = (name: string) =>
    JSON.stringify({
      blocks: [{ type: "tool_use", id: name, name, input: { eventId } }],
      stopReason: "tool_use",
    });
  const reply = (content: string) =>
    JSON.stringify({
      blocks: [{ type: "text", content }],
      stopReason: "end_turn",
    });
  h.send
    .mockResolvedValueOnce(tool("get_event_detail"))
    .mockResolvedValueOnce(tool("delete_event"))
    .mockResolvedValueOnce(reply(text));
  const sending = chat().sendMessage("出来事を削除し、残りの手順を確認して");
  await vi.waitFor(() => {
    expect(chat().error).toBeFalsy();
    expect(notice).toHaveBeenCalled();
    expect(h.loopEnd).toHaveBeenCalledOnce();
  }, wait);
  const { interactionId } = notice.mock.calls[0]![0];
  const card = () => api.getAgentApproval({ projectId, interactionId });
  const approve = () =>
    api.answerAgentApproval({ projectId, interactionId, decision: "approved" });
  expect(await card()).toMatchObject({
    kind: "awaiting",
    toolCallId: "delete_event",
  });
  expect(h.send).toHaveBeenCalledTimes(3);
  expect(notice.mock.invocationCallOrder[0]).toBeLessThan(
    h.send.mock.invocationCallOrder[2]!,
  );
  expect(h.owner.activeTurnCount()).toBe(1);
  expect(chat().isStreaming).toBe(true);
  expect(h.remove).not.toHaveBeenCalled();
  const confirm = await renderer("@/application/lifecycle/chatStopConfirm");
  const settle = async (sent = sending) => {
    await sent;
    await vi.waitFor(() => expect(chat().isStreaming).toBe(false), wait);
  };
  const sendAgain = async () => {
    expect(await open(source)).toBe("opened");
    await select();
    h.send.mockResolvedValueOnce(reply("次の返事"));
    await settle(chat().sendMessage("続けて"));
    expect(h.start).toHaveBeenCalledTimes(2);
    expect((await saved()).messages).toContainEqual({
      role: "assistant",
      content: "次の返事",
    });
  };
  return {
    ...h,
    source,
    other,
    workspace,
    open,
    card,
    approve,
    confirm,
    settle,
    saved,
    sendAgain,
  };
}

// BackupRestoreSection の中断確認から復元まで。ボタンと復元後の再読込は扱わない。
async function restore(confirm: Confirmation) {
  const decision = confirm.confirmStopActiveTurn("restore", "workspace_switch");
  if (decision !== true && !confirm.canProceedAfterChatStop(await decision))
    return "blocked";
  const { restoreBackupWithWorkspaceAuthority } = await renderer(
    "@/features/settings/backupRestoreAuthority",
  );
  await restoreBackupWithWorkspaceAuthority(backup);
  return "restored";
}

it.each([
  ["switch", true],
  ["switch", false],
  ["restore", false],
  ["restore", true],
] as const)(
  "返事の後も承認を待つ間の %s（中断の了承: %s）",
  async (kind, accept) => {
    const h = await pendingTurn(kind === "restore");
    const operation = kind === "switch" ? h.open(h.other) : restore(h.confirm);
    const request = h.confirm.useChatStopConfirmStore.getState().request;
    expect(request?.kind).toBe(kind);
    request!.answer(accept);
    if (!accept) {
      expect(await operation).toBe("blocked");
      expect(h.workspace().activeWorkspacePath).toBe(h.source);
      expect(await h.card()).toMatchObject({ kind: "awaiting" });
      expect(await h.approve()).toBe("accepted");
      await h.settle();
      expect(await h.start.mock.results[0]!.value).toMatchObject({
        loopResult: { stoppedReason: "completed" },
      });
      expect(h.decide).toHaveBeenCalledOnce();
      expect(h.remove).toHaveBeenCalledOnce();
      expect((await h.saved()).event).toBe(false);
      return;
    }
    expect(await operation).toBe(kind === "switch" ? "opened" : "restored");
    await h.settle();
    expect(h.waits.size).toBe(0);
    expect(await h.card()).not.toMatchObject({ kind: "awaiting" });
    expect(await h.approve()).not.toBe("accepted");
    expect(h.decide).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
    const saved = await h.saved();
    expect(saved.event).toBe(true);
    if (kind === "switch") {
      expect(h.workspace().activeWorkspacePath).toBe(h.other);
      expect(saved.messages).toContainEqual({
        role: "assistant",
        content: text,
      });
      await h.sendAgain();
    } else expect(saved.messages).toHaveLength(0);
  },
);

it("返事の後の承認を待たずに制限を有効にする", async () => {
  const h = await pendingTurn();
  const { activateThroughMain } =
    await import("./profileActivation.test.support.js");
  expect(await activateThroughMain(h.backend, h.profile)).toMatchObject({
    status: "activated",
  });
  await h.settle();
  expect(h.waits.size).toBe(0);
  expect(h.decide).not.toHaveBeenCalled();
  expect(h.remove).not.toHaveBeenCalled();
  const saved = await h.saved();
  expect(saved.event).toBe(true);
  console.info(
    "制限有効化時の返事の保存:",
    saved.messages.some(
      (row) => row.role === "assistant" && row.content === text,
    ),
    "返事の行数:",
    saved.messages.filter((row) => row.role === "assistant").length,
  );
});

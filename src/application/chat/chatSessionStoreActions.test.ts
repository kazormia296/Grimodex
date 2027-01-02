import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as chatApi from "@/features/chat/chatApi";
import { useChatStore } from "@/features/chat/chatStore";
import type { ChatSession } from "@/features/chat/chatTypes";
import {
  createChatUserQuestionRuntime,
  createChatUserQuestionStoreActions,
} from "./chatUserQuestionRuntime";

const session = (id: string): ChatSession => ({
  id,
  projectId: "p",
  title: id,
  titleManual: 0,
  model: "",
  nodeId: "scene",
  codexAnchorId: null,
  snippetAnchorId: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
});
const { getState, setState } = useChatStore;
const initial = getState();

beforeEach(() => {
  setState({
    activeProjectId: "p",
    activeSceneId: "scene",
    activeSessionId: "A",
    sessions: [session("A"), session("B")],
    streamingSessionIds: new Set(["A"]),
    isStreaming: true,
    stopGeneration: vi.fn(),
  });
  vi.spyOn(chatApi, "getSessionForProject").mockImplementation(async (id) =>
    session(id),
  );
  vi.spyOn(chatApi, "listMessages").mockResolvedValue([]);
  vi.spyOn(chatApi, "listSummaries").mockResolvedValue([]);
});

afterEach(() => {
  setState(initial, true);
  vi.restoreAllMocks();
});

it("会話の分岐は参照だけを置き、場面とノートの言及は元の会話で編集できる", async () => {
  const ids = ["other-scene", "note"];
  const message = {
    id: "user",
    sessionId: "A",
    role: "user" as const,
    content: "@場面 と @資料",
    metadata: JSON.stringify({ mentioned_scene_ids: ids }),
    createdAt: session("A").createdAt,
  };
  setState({
    messages: [message],
    isStreaming: false,
    streamingSessionIds: new Set(),
  });
  vi.spyOn(chatApi, "createSession").mockResolvedValue(session("C"));
  vi.spyOn(chatApi, "addMessage").mockImplementation(
    async (sessionId, role, content) => ({
      id: "link",
      sessionId,
      role,
      content,
      createdAt: session("C").createdAt,
    }),
  );
  vi.mocked(chatApi.listMessages).mockResolvedValue([message]);
  vi.spyOn(chatApi, "deleteMessages").mockResolvedValue();
  await getState().createLinkedSession();
  expect(getState().messages).toMatchObject([
    { sessionId: "C", role: "system" },
  ]);
  expect(getState().messages[0].metadata).toBeFalsy();
  await getState().selectSession("A");
  expect(getState().editUserMessage(message.id)).toEqual({
    content: message.content,
    mentionedSceneIds: ids,
  });
});

it("元の行が削除された要約のある会話を開くと、残った行を要約前の表示にする", async () => {
  const row = (id: string) => ({
    id,
    sessionId: "B",
    role: "user" as const,
    content: id,
    isSummarized: 1,
    createdAt: session("B").createdAt,
  });
  const summary = (id: string, generation: number, sourceMsgCount: number) => ({
    id,
    sessionId: "B",
    summary: id,
    sourceMessageIds: [`row-${id}`],
    sourceMsgCount,
    generation,
    createdAt: session("B").createdAt,
  });
  vi.mocked(chatApi.listMessages).mockResolvedValue([
    row("row-1"),
    row("row-2"),
  ]);
  vi.mocked(chatApi.listSummaries).mockResolvedValue([
    summary("1", 1, 1),
    summary("2", 2, 2),
  ]);
  await getState().selectSession("B");
  expect(getState().messages).toMatchObject([
    { id: "row-1", isSummarized: 1 },
    { id: "row-2", isSummarized: 0 },
  ]);
  expect(getState()).toMatchObject({
    summaryCount: 1,
    maxSummaryGeneration: 1,
  });
});

it("返事中の会話を止めずに別の会話と場面へ移動できる", async () => {
  await getState().selectSession("B");
  expect(getState().activeSessionId).toBe("B");
  await getState().selectSession("A");
  getState().setActiveSceneId("next");
  expect(getState().activeSceneId).toBe("next");
  expect(getState().stopGeneration).not.toHaveBeenCalled();
});

it("返事中でも新規会話を作成でき、裏の回の会話は削除できない", async () => {
  vi.spyOn(chatApi, "createSession").mockResolvedValue(session("C"));
  const remove = vi.spyOn(chatApi, "deleteSession").mockResolvedValue();
  await getState().createNewSession("p", "C", "scene");
  expect(getState().activeSessionId).toBe("C");
  await getState().deleteSession("A");
  expect(remove).not.toHaveBeenCalled();
});

it("裏の質問を切替でも履歴消去でも閉じず、起点に戻って回答する", async () => {
  const runtime = createChatUserQuestionRuntime();
  const abortTurn = vi.fn();
  const resolve = vi.fn();
  const clear = vi
    .spyOn(chatApi, "clearProjectChatHistory")
    .mockResolvedValue();
  setState(
    createChatUserQuestionStoreActions({ get: getState, runtime, abortTurn }),
  );
  runtime.register(
    {
      projectId: "p",
      sceneId: "scene",
      sessionId: "A",
      toolCallId: "question",
      spec: {
        questions: [
          { question: "Q", kind: "text", options: [], allowFreeText: true },
        ],
      },
      dismissNote: "dismissed",
    },
    resolve,
    setState,
  );
  await getState().selectSession("B");
  expect(getState().activeSessionId).toBe("B");
  expect(resolve).not.toHaveBeenCalled();
  await expect(getState().clearProjectChatHistory("p")).rejects.toThrow();
  expect(clear).not.toHaveBeenCalled();
  expect(abortTurn).not.toHaveBeenCalled();
  getState().dismissUserQuestion();
  expect(resolve).not.toHaveBeenCalled();
  await getState().selectSession("A");
  const answer = { answers: [{ questionIndex: 0, question: "Q", text: "OK" }] };
  getState().resolveUserQuestion(answer);
  expect(resolve).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ content: answer }),
  );
});

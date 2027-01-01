import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { registerChatContextPreparation } from "@/application/chat/chatContextPreparation";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useChatStore } from "@/features/chat/chatStore";
import {
  registerSaveHandler,
  unregisterSaveHandler,
} from "@/features/editor/editorSaveRegistry";
import { createProject } from "@/features/project/api";
import * as tree from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { chatContextPreparationComposition } from "./chatContextPreparationComposition";

vi.mock("tiktoken/lite/tiktoken_bg.wasm?url", () => {
  const wasm = readFileSync(
    new URL(
      "../../../node_modules/tiktoken/lite/tiktoken_bg.wasm",
      import.meta.url,
    ),
  );
  return { default: `data:application/wasm;base64,${wasm.toString("base64")}` };
});

function doc(text: string) {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}

const oldBody = "差し替え前の本文";
const newBody = "差し替え後の本文";
let projectId: string;
let noteId: string;

beforeEach(async () => {
  onTestFinished(
    registerChatContextPreparation(chatContextPreparationComposition),
  );
  projectId = crypto.randomUUID();
  noteId = crypto.randomUUID();
  const sceneId = crypto.randomUUID();
  await createProject({ id: projectId, title: "試験用の作品" });
  publishCurrentProjectId(projectId);
  await tree.createNode({
    projectId,
    id: sceneId,
    nodeType: "scene",
    title: "場面",
    sortOrder: "a0",
  });
  await tree.createNode({
    projectId,
    id: noteId,
    nodeType: "note",
    title: "常時の資料",
    sortOrder: "a1",
    content: doc(oldBody),
  });
  await useTreeStore.getState().reloadTreeOrThrow(projectId);
  await useTreeStore.getState().patchNode(noteId, { contextMode: "always" });
  useChatStore.setState({ activeProjectId: projectId, activeSceneId: sceneId });
});

afterEach(() => {
  vi.restoreAllMocks();
  publishCurrentProjectId(null);
  useChatStore.setState(useChatStore.getInitialState(), true);
  useTreeStore.setState(useTreeStore.getInitialState(), true);
});

async function send(mentionedCodexIds: string[] = []) {
  const result = await useChatStore.getState().refreshContextLayers({
    purpose: "send",
    strict: true,
    privacy: "private",
    mentionedCodexIds,
  });
  if (!result) throw new Error("文脈が作られなかった");
  return result;
}

it("除外しない常時のノートは保存した本文が入る（対照）", async () => {
  expect((await send()).prompt.match(/<note>.*?<\/note>/s)?.[0]).toContain(
    oldBody,
  );
});

it("除外中に本文を差し替えて保存した後、常時に戻すと新しい本文だけが入る", async () => {
  const { patchNode } = useTreeStore.getState();
  await patchNode(noteId, { contextMode: "hidden" });
  await tree.saveSceneContent(noteId, doc(newBody));
  expect((await send()).prompt).not.toContain("<note>");
  await patchNode(noteId, { contextMode: "always" });
  const result = await send();
  expect(result.prompt.match(/<note>.*?<\/note>/s)?.[0]).toContain(newBody);
  expect(
    [result.prompt, ...(result.cacheSegments ?? []), result.volatileTail].join(
      "\n",
    ),
  ).not.toContain(oldBody);
});

it("常時と言及が重なっても、対象の2件だけを1回ずつ読む", async () => {
  const ids = [];
  for (const [index, contextMode] of [
    "mentioned",
    "mentioned",
    "hidden",
    "always",
    "suppress",
  ].entries()) {
    const id = crypto.randomUUID();
    ids.push(id);
    await tree.createNode({
      projectId,
      id,
      nodeType: "note",
      title: `資料${index}`,
      sortOrder: `a${index + 2}`,
    });
    await tree.updateNode(id, { contextMode });
  }
  await useTreeStore.getState().reloadTreeOrThrow(projectId);
  const [mentioned, , hidden, excluded, suppressed] = ids;
  useChatStore.setState({ excludedAutoEntryIds: [excluded] });
  const body = "字".repeat(1500) + "末";
  for (const id of [noteId, mentioned])
    await tree.saveSceneContent(id, doc(body));
  const read = vi.spyOn(tree, "getNode");
  const readAll = vi.spyOn(tree, "listNoteContents");
  const { prompt } = await send([
    noteId,
    mentioned,
    hidden,
    excluded,
    suppressed,
  ]);
  expect(readAll).not.toHaveBeenCalled();
  const readIds = read.mock.calls
    .map(([id]) => id)
    .filter((id) => id !== useChatStore.getState().activeSceneId);
  expect(readIds.sort()).toEqual([noteId, mentioned].sort());
  expect(prompt.match(/字{1500}…/g)).toHaveLength(2);
  expect(prompt).not.toContain(body);
});

function openNote(save: () => Promise<void>) {
  const key = { kind: "tree", id: noteId, storage: "database" } as const;
  registerSaveHandler(key, save);
  onTestFinished(() => unregisterSaveHandler(key, save));
}

it("表示の更新は保存を起こさず、保存済みの本文を使う", async () => {
  await tree.saveSceneContent(noteId, doc(newBody));
  const save = vi.fn(async () => {});
  openNote(save);
  const result = await useChatStore
    .getState()
    .refreshContextLayers({ purpose: "live", strict: true });
  expect(result?.prompt).toContain(newBody);
  expect(save).not.toHaveBeenCalled();
});

it("保存を待つ間に除外に変わったノートは送らない", async () => {
  openNote(async () => {
    await useTreeStore.getState().patchNode(noteId, { contextMode: "hidden" });
  });
  expect((await send()).prompt).not.toContain("<note>");
});

it.each(["別の場面", "ノート自身"])(
  "%sからの送信で、開いたノートの保存が済んでから本文を読む",
  async (focus) => {
    if (focus === "ノート自身")
      useChatStore.setState({ activeSceneId: noteId });
    const save = vi.fn(async () => {
      await tree.saveSceneContent(noteId, doc(newBody));
    });
    openNote(save);
    const { prompt } = await send();
    expect(save).toHaveBeenCalledOnce();
    expect(prompt.match(/<note>.*?<\/note>/s)?.[0]).toContain(newBody);
    expect(prompt).not.toContain(oldBody);
  },
);

it.each(["読取", "一覧", "保存"])(
  "%sの失敗時は旧本文を使わず ContextBar に取得不可を渡す",
  async (operation) => {
    if (operation === "一覧") {
      vi.spyOn(tree, "listNodes").mockRejectedValue(new Error("list failed"));
    } else if (operation === "読取") {
      const getNode = tree.getNode;
      vi.spyOn(tree, "getNode").mockImplementation(async (id) => {
        if (id === noteId) throw new Error("read failed");
        return getNode(id);
      });
    } else {
      openNote(async () => {
        throw new Error("save failed");
      });
    }
    const result = await send();
    expect(result.prompt).not.toContain(oldBody);
    expect(result.prompt).not.toContain("<note>");
    const { contextPlan, sessionStableCodexIds } = useChatStore.getState();
    expect(contextPlan?.decisions).toContainEqual(
      expect.objectContaining({ key: `note:${noteId}`, status: "unavailable" }),
    );
    expect(sessionStableCodexIds).not.toContain(noteId);
  },
);

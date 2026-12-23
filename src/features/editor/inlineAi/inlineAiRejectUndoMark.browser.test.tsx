import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { collectQuiescenceParticipantRecovery } from "@/application/lifecycle/quiescenceParticipants";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { useTrashBinStore } from "@/features/trash-bin/trashBinStore";
import { useTreeStore } from "@/features/tree/treeStore";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { EditorPane } from "../EditorPane";
import { trashBinCaptureKey } from "../TrashBinCapturePlugin";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "../document/documentKey";
import { useEditorStore } from "../editorStore";
import {
  docText,
  flush,
  installSceneStorage,
} from "../sceneBodyDateSave.testSupport";
import { deriveSceneBodySnapshot } from "../sceneBodySnapshot";
import { repairTabGroups } from "../tabGroupInvariant";
import { useTabStore } from "../tabStore";
import { getSplitSceneEditors } from "./editorDocumentRegistry";
import { useInlineAiStore } from "./inlineAiStore";

const original = "old body";
const generated = "生成した文";
const scene = makeNodeData({ id: "scene-reject", projectId: "project-reject" });
const stream = vi.hoisted(() => vi.fn());
vi.mock("../tabGroupInvariant", { spy: true });
vi.mock("./inlineAiApi", async (original) => ({
  ...(await original<typeof import("./inlineAiApi")>()),
  generateInlineAi: async (
    _: unknown,
    __: unknown,
    chunk: (text: string) => void,
  ) => {
    chunk(generated);
    return {
      text: generated,
      model: "test-model",
      stopReason: "end_turn",
      promptText: "",
    };
  },
}));
vi.mock("../beat/streamInlineAiText", () => ({ streamInlineAiText: stream }));
vi.mock("@/features/ab-test/api", () => ({
  createAbRun: async () => ({ id: "record" }),
  setAbRunChosen: vi.fn(),
}));
vi.mock("@/features/ai-audit/api", async (original) => ({
  ...(await original<typeof import("@/features/ai-audit/api")>()),
  snapshotAiAuditWorkspacePath: () => "/workspace",
  beginAiAuditExecutionInWorkspace: async () => ({
    executionId: crypto.randomUUID(),
  }),
  cacheHitAiAuditExecution: vi.fn(),
}));

beforeAll(async () => {
  await import("@/features/ab-test/AbInlineDialog");
  await import("./InlineAIPalette");
}, 30_000);

afterEach(() => {
  useTabStore.setState(useTabStore.getInitialState());
  publishCurrentProjectId(null);
  vi.mocked(repairTabGroups).mockReset();
});

async function openScene(split: boolean) {
  await i18next.changeLanguage("ja");
  publishCurrentProjectId(scene.projectId);
  setCurrentWorkspaceIdentity({ path: "/reject.gdx", openRevision: 1 });
  seedWritableProject();
  useAiSettingsStore.setState({
    settings: { ...DEFAULT_AI_SETTINGS },
    hasApiKey: true,
  });
  const storage = installSceneStorage(scene, "[]");
  vi.stubGlobal("grimodex", {
    ...storage.bridge,
    invoke: async (...args: Parameters<typeof storage.bridge.invoke>) =>
      args[0] === "get_global_settings"
        ? { ok: true, value: {} }
        : storage.bridge.invoke(...args),
  });
  useTreeStore.setState({
    projectId: scene.projectId,
    nodes: [scene],
    scenes: [scene],
    activeSceneId: scene.id,
  });
  useTabStore.getState().openPinned(scene.id);
  const pane = (groupIndex: 0 | 1) => (
    <EditorPane
      nodeId={scene.id}
      contentType="scene"
      groupIndex={groupIndex}
      inputProjectionAuthority={split ? "workspace" : "standalone"}
      onFocus={() => {}}
    />
  );
  render(pane(0));
  await waitFor(() =>
    expect(useEditorStore.getState().editor?.getText()).toBe(original),
  );
  const editor = useEditorStore.getState().editor!;
  const key = encodeDocumentKey(documentKeyForEditor("scene", scene.id));
  if (split) {
    vi.mocked(repairTabGroups).mockImplementation((_prev, next) => next);
    act(() =>
      useTabStore.setState({
        secondaryTabs: useTabStore.getState().tabs,
        secondaryActiveTabId: scene.id,
        secondaryGroupOpen: true,
        activeGroupIndex: 0,
      }),
    );
    render(pane(1));
    await waitFor(() => expect(getSplitSceneEditors(key)).toHaveLength(2));
  }
  const peer = getSplitSceneEditors(key).find((ed) => ed !== editor);
  await act(async () => {
    editor.commands.setTextSelection(original.length + 1);
    editor.view.dom.focus();
    await userEvent.keyboard("{Control>}{Shift>}[Space]{/Shift}{/Control}");
  });
  return { editor, peer, storage };
}

async function reject(editor: Editor) {
  await waitFor(() =>
    expect(useInlineAiStore.getState().status).toBe("diffShown"),
  );
  expect(editor.getText()).toBe(original + generated);
  fireEvent.click(await screen.findByText(i18next.t("inlineAi.reject")));
  await waitFor(() => expect(editor.getText()).toBe(original));
}

function restore(editor: Editor) {
  act(() => {
    editor.commands.undo();
  });
  expect(editor.getText()).toBe(original + generated);
  const { doc } = editor.state;
  expect(
    doc
      .nodeAt(original.length + 1)
      ?.marks.find((mark) => mark.type.name === "authorship")?.attrs.source,
  ).toBe("ai");
  expect(deriveSceneBodySnapshot(doc, []).authorshipSpans).toContainEqual(
    expect.objectContaining({
      fromPos: original.length + 1,
      toPos: original.length + generated.length + 1,
      source: "ai",
    }),
  );
}

it("破棄した文を保存・相手の画面・ゴミ箱へ送らず、履歴から入れ直すと本文と保存の入力に AI の印がある", async () => {
  const { editor, peer, storage } = await openScene(true);
  expect(peer?.getText()).toBe(original);
  const mirrored: string[] = [];
  peer!.on("transaction", ({ transaction }) => {
    if (transaction.docChanged) mirrored.push(transaction.doc.textContent);
  });
  expect(trashBinCaptureKey.getState(editor.state)?.origin?.id).toBe(scene.id);
  const pending = useTrashBinStore.getState().pendingQueue.length;
  const input = await screen.findByPlaceholderText(
    i18next.t("inlineAi.additionalPrompt"),
  );
  await waitFor(() => expect(input).toHaveFocus());
  await act(async () => userEvent.keyboard("{Enter}"));
  await reject(editor);
  expect(collectQuiescenceParticipantRecovery()).not.toContainEqual(
    expect.objectContaining({ kind: "trash-capture" }),
  );
  await flush();
  expect(
    storage.bodyWrites().map((write) => docText(String(write.contentJson))),
  ).toEqual([original]);
  expect(storage.bodyWrites()[0].authorshipSpans).toEqual([]);
  expect(peer!.getText()).toBe(original);
  expect(mirrored.every((text) => text === original)).toBe(true);
  expect(useTrashBinStore.getState().pendingQueue).toHaveLength(pending);
  restore(editor);
  await waitFor(() => expect(peer!.getText()).toBe(original + generated));
  await flush();
  const saved = editor.schema.nodeFromJSON(JSON.parse(storage.row.content));
  expect(saved.eq(editor.state.doc)).toBe(true);
});

it("A/B で採用した候補を破棄して履歴から入れ直すと AI の印がある", async () => {
  const { editor } = await openScene(false);
  const click = async (name: string) => {
    const target = await screen.findByRole("button", { name });
    await act(async () => userEvent.click(target));
  };
  await click(i18next.t("inlineAi.commands.continue.label"));
  await click("A/B");
  const prompt = await screen.findByPlaceholderText(
    i18next.t("abTest.promptVariantPlaceholder"),
  );
  await act(async () => userEvent.fill(prompt, "B"));
  stream
    .mockResolvedValueOnce({ ok: true, text: generated })
    .mockResolvedValueOnce({ ok: true, text: "別案" });
  await click(i18next.t("abTest.run"));
  await screen.findByText("別案");
  fireEvent.click(
    screen.getAllByRole("button", { name: i18next.t("abTest.adopt") })[0],
  );
  await reject(editor);
  restore(editor);
});

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "./document/documentKey";
import { EditorPane } from "./EditorPane";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  saveDocument,
} from "./editorSaveRegistry";
import { useEditorStore } from "./editorStore";
import { getSplitSceneEditors } from "./inlineAi/editorDocumentRegistry";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { repairTabGroups } from "./tabGroupInvariant";
import { useTabStore } from "./tabStore";

const h = vi.hoisted(() => ({
  stream: vi.fn(),
  chosen: vi.fn(),
  create: vi.fn(async () => ({ id: "record" })),
  afterSave: vi.fn(),
}));
// 遅延の画面を先に読み込み、最初の試験の待ちに初回の読込みを含めない。
beforeAll(async () => {
  await import("@/features/ab-test/AbInlineDialog");
  await import("@/features/editor/inlineAi/InlineAIPalette");
}, 30_000);

vi.mock("./tabGroupInvariant", { spy: true });
vi.mock("./editorSaveRegistry", async (original) => {
  const actual = await original<typeof import("./editorSaveRegistry")>();
  return {
    ...actual,
    saveDocument: vi.fn(
      async (...args: Parameters<typeof actual.saveDocument>) => {
        await actual.saveDocument(...args);
        await h.afterSave();
      },
    ),
  };
});
vi.mock("./beat/streamInlineAiText", () => ({ streamInlineAiText: h.stream }));
vi.mock("@/features/ab-test/api", () => ({
  createAbRun: h.create,
  setAbRunChosen: h.chosen,
}));
vi.mock("@/features/ai-audit/api", async (original) => ({
  ...(await original<typeof import("@/features/ai-audit/api")>()),
  snapshotAiAuditWorkspacePath: () => "/workspace",
  beginAiAuditExecutionInWorkspace: async () => ({
    executionId: crypto.randomUUID(),
  }),
  cacheHitAiAuditExecution: vi.fn(),
}));

const projectId = "project-ab";
const scene = makeNodeData({ id: "scene-a", projectId });
const other = makeNodeData({ id: "scene-b", projectId });
const original = "元の文";
const second = "別の文";
const firstChoice = "候補甲";
const secondChoice = "候補乙";
const ai = useInlineAiStore.getState;
const shown = vi.fn();
const writes = vi.fn();
let unsubscribe: () => void;
let owner: Editor | undefined;

function installBridge() {
  vi.stubGlobal("grimodex", {
    shell: "electron",
    invoke: async (command: string, args?: Record<string, unknown>) => {
      if (command === "db_execute") {
        const sql = args?.sql as string;
        const id = (args?.params as unknown[])[0];
        let rows: unknown[][] = [];
        if (
          sql.includes('from "tree_nodes"') &&
          (id === scene.id || id === other.id)
        ) {
          const content = JSON.stringify({
            type: "doc",
            content: [
              {
                type: "paragraph",
                content: [
                  { type: "text", text: id === scene.id ? original : second },
                ],
              },
            ],
          });
          if (sql.startsWith('select "version" from')) rows = [[0]];
          if (
            sql.startsWith(
              'select "content", "unplaced_beats_doc", "project_id", "version"',
            )
          )
            rows = [[content, "[]", projectId, 0]];
          if (
            sql.startsWith(
              'select "version", "content", "unplaced_beats_doc", "source_uri", "updated_at"',
            )
          )
            rows = [[0, content, "[]", null, "2026-12-22T00:00:00.000Z"]];
          if (sql.startsWith('select "id", "node_type", "context_mode"'))
            rows = [[id, "scene", null]];
        }
        return { ok: true, value: { rows } };
      }
      if (command === "save_scene_body_bundle") writes(args?.payload);
      return {
        ok: true,
        value:
          command === "list_annotations_for_scene" ? { annotations: [] } : [],
      };
    },
  });
}

afterEach(() => {
  unsubscribe?.();
  cleanup();
  discardAllAutoSaves();
  _resetRetainedEditorRecoveryDraftsForTests();
  ai().reset();
  owner?.destroy();
  owner = undefined;
  useTabStore.setState(useTabStore.getInitialState());
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  vi.mocked(repairTabGroups).mockReset();
  h.stream.mockReset();
  h.chosen.mockReset();
  h.afterSave.mockReset();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function mount(split = false) {
  installBridge();
  await i18next.changeLanguage("ja");
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: "/ab.gdx", openRevision: 1 });
  seedWritableProject();
  useAiSettingsStore.setState({
    settings: { ...DEFAULT_AI_SETTINGS },
    hasApiKey: true,
  });
  const scenes = [scene, other];
  useTreeStore.setState({
    projectId,
    nodes: scenes,
    scenes,
    activeSceneId: scene.id,
  });
  useTabStore.getState().openPinned(scene.id);
  const pane = (nodeId: string, groupIndex: 0 | 1 = 0) => (
    <EditorPane
      nodeId={nodeId}
      contentType="scene"
      groupIndex={groupIndex}
      inputProjectionAuthority={split ? "workspace" : "standalone"}
      onFocus={() => {}}
    />
  );
  const view = render(pane(scene.id));
  await waitFor(() =>
    expect(useEditorStore.getState().editor?.getText()).toBe(original),
  );
  const editor = useEditorStore.getState().editor!;
  if (split) {
    // 同一場面を両側に表示する防御の試験に限定する。
    vi.mocked(repairTabGroups).mockImplementation((_prev, next) => next);
    act(() =>
      useTabStore.setState({
        secondaryTabs: useTabStore.getState().tabs,
        secondaryActiveTabId: scene.id,
        secondaryGroupOpen: true,
        activeGroupIndex: 0,
      }),
    );
    render(pane(scene.id, 1));
    const key = encodeDocumentKey(documentKeyForEditor("scene", scene.id));
    await waitFor(() => expect(getSplitSceneEditors(key)).toHaveLength(2));
  }
  async function switchTo(id: string, text: string) {
    act(() => useTabStore.getState().openPinned(id));
    view.rerender(pane(id));
    await waitFor(() => expect(editor.getText()).toBe(text));
  }
  unsubscribe = useInlineAiStore.subscribe((next, prev) => {
    if (next.status === "diffShown" && prev.status !== "diffShown")
      shown(next.activeEditor);
  });
  vi.mocked(saveDocument).mockClear();
  return { editor, switchTo };
}

function beginOtherAi() {
  owner = new Editor({ extensions: [StarterKit] });
  act(() => {
    expect(
      ai().startGeneration({
        commandId: "continue",
        mode: "insert",
        originalRange: null,
        originalText: "",
        insertPos: 1,
        abortController: new AbortController(),
        activeEditor: owner,
      }),
    ).toBe(true);
  });
}

const button = (name: string) => screen.findByRole("button", { name });
async function click(name: string) {
  const target = await button(name);
  await act(async () => userEvent.click(target));
}
const run = () => click(i18next.t("abTest.run"));
async function setPrompt(value: string) {
  const field = await screen.findByPlaceholderText(
    i18next.t("abTest.promptVariantPlaceholder"),
  );
  await act(async () => userEvent.fill(field, value));
}
const dialog = () =>
  screen.queryByRole("dialog", { name: i18next.t("abTest.inlineTitle") });

async function open(editor: Editor, command = "continue") {
  await act(async () => {
    editor.commands.setTextSelection(original.length + 1);
    editor.view.dom.focus();
    await userEvent.keyboard("{Control>}{Shift>}[Space]{/Shift}{/Control}");
  });
  await click(i18next.t(`inlineAi.commands.${command}.label`));
  await click("A/B");
  await setPrompt("B");
}

async function compare(editor: Editor, command = "continue") {
  await open(editor, command);
  h.stream
    .mockResolvedValueOnce({ ok: true, text: firstChoice })
    .mockResolvedValueOnce({ ok: true, text: secondChoice });
  await run();
  await screen.findByText(secondChoice);
}

async function choose(index: number) {
  const choices = screen.getAllByRole("button", {
    name: i18next.t("abTest.adopt"),
  });
  expect(choices[index]).toBeEnabled();
  await act(async () => fireEvent.click(choices[index]));
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function holdChoice(split: boolean, index = 0) {
  const wait = gate();
  const pending = split ? h.afterSave : h.chosen;
  pending.mockReturnValueOnce(wait.promise);
  await choose(index);
  await waitFor(() => expect(pending).toHaveBeenCalledOnce());
  expect(shown).not.toHaveBeenCalled();
  expect(dialog()).not.toBeNull();
  return () => act(async () => wait.release());
}

function expectUnshown(editor: Editor, open = true, text = original) {
  expect(shown).not.toHaveBeenCalled();
  expect(editor.getText()).toBe(text);
  expect(!!dialog()).toBe(open);
}

async function expectShown(editor: Editor, text = firstChoice) {
  await waitFor(() => expect(dialog()).toBeNull());
  expect(shown).toHaveBeenCalledExactlyOnceWith(editor);
  expect(editor.getText()).toBe(original + text);
}

it("単一ペインで同期に始められない時は画面を閉じず、選び直すと一度表示する", async () => {
  const { editor } = await mount();
  await compare(editor);
  beginOtherAi();
  const before = ai().attentionNonce;
  await choose(0);
  expect(ai().attentionNonce).toBe(before + 1);
  expectUnshown(editor);
  act(() => ai().reset());
  await choose(0);
  await expectShown(editor);
});

it.each(["continue", "sceneBeat"])(
  "履歴の待ちの間に別の候補を選んでも、最初の候補を一度だけ表示する（%s）",
  async (command) => {
    const { editor } = await mount();
    await compare(editor, command);
    const before = writes.mock.calls.length;
    const finish = await holdChoice(false);
    await choose(1);
    await finish();
    expect.soft(h.chosen).toHaveBeenCalledOnce();
    expect(writes).toHaveBeenCalledTimes(before);
    expect(saveDocument).not.toHaveBeenCalled();
    await expectShown(editor);
  },
);

it.each(["変更", "削除", "再実行の途中", "再実行の完了"])(
  "分割の保存の待ちの間に選んだ枠が変われば表示しない（%s）",
  async (step) => {
    const { editor } = await mount(true);
    await compare(editor);
    const retrying = step === "再実行の途中";
    const finish = await holdChoice(true, retrying ? 0 : 1);
    const retry = gate();
    if (step === "変更" || retrying) await setPrompt("C");
    if (step === "削除") await click(i18next.t("abTest.removeSlot"));
    if (retrying) {
      h.stream.mockImplementationOnce(async () => {
        await retry.promise;
        return { ok: true, text: "候補丙" };
      });
      await run();
      await waitFor(() => expect(h.stream).toHaveBeenCalledTimes(3));
    }
    if (step === "再実行の完了") {
      await run();
      await waitFor(() => expect(h.create).toHaveBeenCalledTimes(2));
      expect(await button(i18next.t("abTest.run"))).toBeEnabled();
      expect(h.stream).toHaveBeenCalledTimes(2);
    }
    await finish();
    expectUnshown(editor);
    if (retrying) {
      await act(async () => retry.release());
      await screen.findByText("候補丙");
    }
    await choose(retrying ? 1 : 0);
    await expectShown(editor, retrying ? "候補丙" : firstChoice);
  },
);

it("分割の保存の待ちの間に別の候補を選んでも、保存と表示は一回", async () => {
  const { editor } = await mount(true);
  await compare(editor);
  const before = writes.mock.calls.length;
  const finish = await holdChoice(true);
  await choose(1);
  await finish();
  expect.soft(saveDocument).toHaveBeenCalledOnce();
  expect.soft(h.chosen).toHaveBeenCalledOnce();
  expect(writes).toHaveBeenCalledTimes(before);
  await expectShown(editor);
});

it("保存の待ちの間に閉じて開き直しても、古い候補を表示せず、新しい画面も閉じない", async () => {
  const { editor } = await mount(true);
  await compare(editor);
  const finish = await holdChoice(true);
  await act(async () => userEvent.keyboard("{Escape}"));
  await waitFor(() => expect(dialog()).toBeNull());
  await compare(editor);
  await finish();
  expectUnshown(editor);
  await choose(1);
  await expectShown(editor, secondChoice);
});

it.each(["履歴", "分割の保存"])(
  "%sの待ちの間に本文が変わったら表示しない",
  async (step) => {
    const split = step !== "履歴";
    const { editor } = await mount(split);
    await compare(editor);
    const finish = await holdChoice(split);
    act(() => {
      editor.commands.insertContent("追記");
    });
    await finish();
    expectUnshown(editor, split, original + "追記");
  },
);

it("別の AI が所有していても、初回と再実行の送信回数は変わらず、所有は動かない", async () => {
  const { editor } = await mount();
  await open(editor);
  beginOtherAi();
  const session = ai().sessionId;
  const check = (count: number) => {
    expect(h.stream).toHaveBeenCalledTimes(count);
    expect(ai().activeEditor).toBe(owner);
    expect(ai().sessionId).toBe(session);
    expectUnshown(editor);
  };
  h.stream.mockResolvedValue({ ok: true, text: firstChoice });
  await run();
  await screen.findAllByText(firstChoice);
  check(2);
  await setPrompt("C");
  h.stream.mockResolvedValueOnce({ ok: true, text: secondChoice });
  await run();
  await screen.findByText(secondChoice);
  check(3);
  expect(saveDocument).not.toHaveBeenCalled();
});

it.each(["履歴", "分割の保存"])(
  "%sの待ちの間に投影が変わったら表示しない",
  async (step) => {
    const split = step !== "履歴";
    const { editor, switchTo } = await mount(split);
    await compare(editor);
    const finish = await holdChoice(split);
    await switchTo(other.id, second);
    expect(dialog()).toBeNull();
    await finish();
    expectUnshown(editor, false, second);
    await switchTo(scene.id, original);
    expectUnshown(editor, false);
  },
);

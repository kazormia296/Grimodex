// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { SceneBeatNode } from "@/features/editor/SceneBeatNode";
import { GeneratedProseBlockNode } from "@/features/editor/GeneratedProseBlockNode";
import { renderHook } from "@testing-library/react";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useInlineAiDiff } from "@/features/editor/inlineAi/useInlineAiDiff";
import { useLinearEditorStore } from "@/features/editor/linearEditorStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useEditorStore } from "@/features/editor/editorStore";
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { registerEditorDocument } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { useTreeStore } from "@/features/tree/treeStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { seedWritableProject } from "@/test-utils/writableProject";
import { useAnnotationStore } from "./annotationStore";
import {
  buildLivePseudoCommentPayload,
  resolvePersonaBrief,
} from "./pseudoCommentPayloadBuilder";
import {
  startLiveReaderComments,
  stopLiveReaderComments,
} from "./liveReaderRuntime";

const SCENE = { kind: "tree", storage: "database", id: "scene" } as const;
const PHASE = { kind: "codex", id: "entry", phaseId: "hidden-phase" } as const;
const invoke = vi.fn(async (command: string, _args?: unknown) => ({
  ok: true,
  value:
    command === "start_post_effect_run"
      ? { run_id: "run" }
      : command === "list_annotations_for_scene"
        ? { annotations: [] }
        : {},
}));
let editor: Editor;
let loadedKey: DocumentKey;

function showDocument(key: DocumentKey) {
  const store = useEditorStore.getState();
  store.setEditor(null);
  loadedKey = key;
  editor.commands.setContent("<p>冒頭。</p>", { emitUpdate: false });
  store.setEditor(editor);
}

const handlers = new Map<string, (payload: unknown) => void>();
const added = "場面の追記".repeat(40) + "。";
const preview = "生成した候補";
const end = 3 + added.length;
const advance = () => vi.advanceTimersByTimeAsync(2_500);

function insert(text = added, pos = 3) {
  editor.commands.insertContentAt(pos, text);
}

async function addText(text: string) {
  insert(text.repeat(40) + "。");
  await advance();
}

function showPreview(target = editor) {
  const ai = useInlineAiStore.getState();
  const from = target === editor ? end : 1;
  expect(
    ai.startGeneration({
      commandId: "continue",
      mode: "insert",
      originalRange: null,
      originalText: "",
      insertPos: from,
      activeEditor: target,
      abortController: new AbortController(),
    }),
  ).toBe(true);
  ai.appendChunk(preview);
  target.view.dispatch(
    target.state.tr
      .insertText(preview, from)
      .setMeta("programmaticInsert", true),
  );
  ai.setGeneratedRange({ from, to: from + preview.length });
  ai.finishGeneration("test");
  expect(target.getText()).toContain(preview);
}

function withdraw(preventUpdate = true) {
  useInlineAiStore.getState().reset();
  editor.view.dispatch(
    editor.state.tr
      .delete(end, end + preview.length)
      .setMeta("preventUpdate", preventUpdate),
  );
}

function threshold(value: number) {
  useSettingsStore.setState(({ cache }) => ({
    cache: { ...cache, "ai.liveReaderThreshold": String(value) },
  }));
}

function holdSettings() {
  let release!: () => void;
  invoke.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve({ ok: true, value: {} });
      }),
  );
  return () => release();
}

function settingsCalls() {
  return invoke.mock.calls.filter(([cmd]) => cmd === "get_ai_settings");
}

async function expectWaiting() {
  await advance();
  expect(readerStarts()).toHaveLength(0);
}

async function expectOneRun(recent = added, accepted = false) {
  await advance();
  expect(readerStarts()).toHaveLength(1);
  const { args } = readerStarts()[0][1] as { args: { scene_text: string } };
  expect(args.scene_text).toContain(
    `[RECENTLY_ADDED]\n${recent}\n[/RECENTLY_ADDED]`,
  );
  expect(args.scene_text.includes(preview)).toBe(accepted);
  handlers.get("post_effect:done")!({
    run_id: "run",
    annotation_count: 0,
    from_cache: true,
  });
  await advance();
  expect(handlers.has("post_effect:done")).toBe(false);
  expect(readerStarts()).toHaveLength(1);
}

function readerStarts() {
  return invoke.mock.calls.filter(([cmd]) => cmd === "start_post_effect_run");
}

describe("live reader document target", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invoke.mockReset();
    vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
    vi.stubGlobal("grimodex", {
      shell: "electron",
      invoke,
      listen: (event: string, handler: (payload: unknown) => void) => {
        handlers.set(event, handler);
        return () => handlers.delete(event);
      },
    });
    publishCurrentProjectId("test-project");
    seedWritableProject();
    setCurrentWorkspaceIdentity({ path: "/test.gdx", openRevision: 1 });
    useTreeStore.setState({
      activeSceneId: SCENE.id,
      scenes: [{ id: SCENE.id, title: "場面", sortOrder: "a0" }],
    });
    useAnnotationStore.setState({ liveReaderEnabled: true });
    editor = new Editor({
      extensions: [StarterKit, SceneBeatNode, GeneratedProseBlockNode],
    });
    registerEditorDocument(editor, () => encodeDocumentKey(loadedKey));
  });

  afterEach(() => {
    stopLiveReaderComments();
    handlers.clear();
    useInlineAiStore.getState().reset();
    useSettingsStore.setState({
      cache: useSettingsStore.getInitialState().cache,
    });
    useLinearEditorStore.setState(useLinearEditorStore.getInitialState());
    useEditorStore.getState().setEditor(null);
    editor.destroy();
    useAnnotationStore.setState({ liveReaderEnabled: false });
    setCurrentWorkspaceIdentity(null);
    publishCurrentProjectId(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    ["Codex Phase", PHASE],
    ["Codex base", { ...PHASE, phaseId: null }],
    ["snippet", { kind: "snippet", id: SCENE.id }],
    ["chronicle event", { kind: "chronicle-event", id: SCENE.id }],
    ["different scene", { ...SCENE, id: "other" }],
  ] as const)("excludes the primary editor for %s", async (_label, key) => {
    showDocument(key);
    startLiveReaderComments();
    await addText("非対象の本文");
    expect(readerStarts()).toHaveLength(0);
  });

  it("uses an empty recorded model before settings load and preserves the saved model", async () => {
    for (const model of [undefined, "saved-model"]) {
      invoke.mockImplementation(async (command: string) => ({
        ok: true,
        value:
          command === "get_ai_settings"
            ? { model }
            : command === "start_post_effect_run"
              ? { run_id: "run" }
              : command === "list_annotations_for_scene"
                ? { annotations: [] }
                : {},
      }));
      showDocument(SCENE);
      startLiveReaderComments();
      await addText("場面の追記");
      expect(readerStarts()[0]?.[1]).toMatchObject({
        args: { model: model ?? "" },
      });
      stopLiveReaderComments();
      invoke.mockReset();
    }
  });

  it("sends edits from the active scene", async () => {
    showDocument(SCENE);
    startLiveReaderComments();
    await addText("場面の追記");
    expect(readerStarts()).toEqual([
      [
        "start_post_effect_run",
        expect.objectContaining({
          args: expect.objectContaining({
            scope_target_id: SCENE.id,
            scene_text: expect.stringContaining("場面の追記"),
          }),
        }),
      ],
    ]);
  });

  it("ビートなしでは従来の改行・送信文・ハッシュ入力を保つ", async () => {
    showDocument(SCENE);
    editor.commands.setContent(
      "<blockquote><p>先頭</p><p></p></blockquote><p>本文</p>",
    );
    startLiveReaderComments();
    insert(added, editor.state.doc.content.size - 1);
    await advance();
    const { doc } = editor.state;
    const digest = vi.mocked(crypto.subtle.digest);
    const sent = digest.mock.lastCall;
    const expected = await buildLivePseudoCommentPayload(
      doc.textBetween(0, doc.content.size, "\n"),
      added,
      "",
      "一般読者",
      resolvePersonaBrief("一般読者", {}, "ja"),
    );
    expect(readerStarts()[0][1]).toMatchObject({
      args: { scene_text: expected.sceneText, input_hash: expected.inputHash },
    });
    expect(sent).toEqual(digest.mock.lastCall);
  });

  it("ビートの打鍵を数えず、生成文と追記だけを送り、生成中のビート編集でも結果を捨てる", async () => {
    showDocument(SCENE);
    editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "blockquote",
          content: [
            { type: "sceneBeat", content: [{ type: "text", text: "構成" }] },
          ],
        },
        {
          type: "generatedProseBlock",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "生成文" }] },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "本文" }] },
      ],
    });
    startLiveReaderComments();
    insert("構成".repeat(100), 2);
    await expectWaiting();
    insert(added, editor.state.doc.content.size - 1);
    await advance();
    expect(readerStarts()).toHaveLength(1);
    expect(readerStarts()[0][1]).toMatchObject({
      args: {
        scene_text: `生成文\n本文[RECENTLY_ADDED]\n${added}\n[/RECENTLY_ADDED]`,
      },
    });
    insert("変更", 2);
    const set = vi.spyOn(useAnnotationStore.getState(), "setAnnotations");
    handlers.get("post_effect:partial")!({
      run_id: "run",
      annotation_id: "a",
      live_comment: { content: "感想", found_text: "本文" },
    });
    handlers.get("post_effect:done")!({
      run_id: "run",
      annotation_count: 1,
      from_cache: true,
    });
    await advance();
    expect(set).not.toHaveBeenCalled();
    expect(
      invoke.mock.calls.some(([cmd]) => cmd === "list_annotations_for_scene"),
    ).toBe(false);
    expect(readerStarts()).toHaveLength(1);
  });

  it("空白だけの追記は送らない", async () => {
    showDocument(SCENE);
    editor.commands.clearContent();
    startLiveReaderComments();
    insert("　".repeat(180), 1);
    await expectWaiting();
  });

  describe("差分の決着", () => {
    beforeEach(() => {
      showDocument(SCENE);
      startLiveReaderComments();
      insert();
    });

    it("差分表示の間は、読者コメントを始めない", async () => {
      showPreview();
      await expectWaiting();
    });

    it("設定の読み込みを待つ間に差分表示になった時も、始めない", async () => {
      const release = holdSettings();
      await expectWaiting();
      expect(settingsCalls()).toHaveLength(1);
      showPreview();
      release();
      await expectWaiting();
      withdraw();
      await expectOneRun();
    });

    describe.each(["差分なし", "差分あり"])("%s", (kind) => {
      it("設定の読み込みが重なっても、始まるのは 1 回", async () => {
        const first = holdSettings();
        const second = holdSettings();
        await expectWaiting();
        threshold(100);
        await expectWaiting();
        expect(settingsCalls()).toHaveLength(2);
        if (kind === "差分あり") {
          showPreview();
          await expectWaiting();
          withdraw();
        }
        first();
        second();
        await expectOneRun();
      });
    });

    it("追記した文を置換して採用した時は、置き換え前の文を送らない", async () => {
      const hook = renderHook(() => useInlineAiDiff(editor));
      try {
        expect(
          hook.result.current.showProvidedText(preview, {
            mode: "replace",
            originalRange: { from: 3, to: end },
          }),
        ).toBe(true);
        hook.result.current.accept();
        expect(editor.getText()).toBe(`冒頭${preview}。`);
        await advance();
        for (const [, request] of readerStarts()) {
          expect(request).toMatchObject({
            args: { scene_text: expect.not.stringContaining(added) },
          });
        }
        expect(readerStarts()).toHaveLength(0);
      } finally {
        hook.unmount();
      }
    });

    it("差分の採用の後に、待っていた回が 1 回だけ始まる", async () => {
      showPreview();
      await expectWaiting();
      for (const value of [90, 100]) {
        threshold(value);
        await expectWaiting();
      }
      useInlineAiStore.getState().reset();
      await expectOneRun(added, true);
    });

    it("却下の後も、待っていた回が 1 回だけ始まる", async () => {
      showPreview();
      await expectWaiting();
      withdraw(false);
      await expectOneRun();
    });

    it("差分の取り下げの後は、本文にある文を送る", async () => {
      showPreview();
      await expectWaiting();
      withdraw();
      await expectOneRun();
    });

    it("取り下げと同じ処理の中の追記は、次の回の追記に数える", async () => {
      showPreview();
      await expectWaiting();
      withdraw();
      insert("続き。", end);
      await expectOneRun(added + "続き。");
    });

    it("同じ処理の中で削除した追記は送らない", async () => {
      showPreview();
      await expectWaiting();
      withdraw();
      insert("続き。", end);
      editor.commands.deleteRange({ from: end, to: end + 3 });
      await expectOneRun();
    });

    it("採用せずに場面を切り替えた時は、始めない", async () => {
      showPreview();
      await expectWaiting();
      withdraw();
      useTreeStore.setState({ activeSceneId: "other" });
      await expectWaiting();
    });

    it.each(["画面", "機能"])(
      "採用せずに閉じた時は、始めない（%s）",
      async (target) => {
        showPreview();
        await expectWaiting();
        withdraw();
        if (target === "画面") useEditorStore.getState().setEditor(null);
        else useAnnotationStore.setState({ liveReaderEnabled: false });
        await expectWaiting();
      },
    );

    it("別の画面の差分表示の間も、読者コメントは始まる", async () => {
      const other = new Editor({ extensions: [StarterKit] });
      try {
        showPreview(other);
        await expectOneRun();
      } finally {
        other.destroy();
      }
    });
  });

  describe("リニアで切替先が未登録の時", () => {
    beforeEach(() => {
      loadedKey = SCENE;
      editor.commands.setContent("<p>冒頭。</p>");
      useLinearEditorStore.getState().registerEditor(SCENE.id, editor);
      useLinearEditorStore.setState({
        focusedEditor: editor,
        focusedSceneId: SCENE.id,
      });
      startLiveReaderComments();
      insert();
    });

    it("採用せずに場面を切り替えた時は、始めない", async () => {
      showPreview();
      await expectWaiting();
      useTreeStore.setState({ activeSceneId: "other" });
      withdraw();
      await expectWaiting();
    });

    it("元の場面に移り直しても、離れた回は始めない", async () => {
      const release = holdSettings();
      showPreview();
      await expectWaiting();
      expect(settingsCalls()).toHaveLength(1);
      withdraw();
      await vi.advanceTimersByTimeAsync(0);
      useTreeStore.setState({ activeSceneId: "other" });
      useTreeStore.setState({ activeSceneId: SCENE.id });
      const next = "次の追記".repeat(40) + "。";
      insert(next, end);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(readerStarts()).toHaveLength(0);
      await expectOneRun(next);
      expect(settingsCalls()).toHaveLength(2);
    });
  });

  it("detaches and reattaches as the same editor switches scene, Codex, scene", async () => {
    showDocument(SCENE);
    startLiveReaderComments();
    const off = vi.spyOn(editor, "off");
    showDocument(PHASE);
    expect(off).toHaveBeenCalledWith("update", expect.any(Function));
    await addText("Phase の追記");
    showDocument(SCENE);
    await addText("場面に戻って追記");
    expect(readerStarts()).toHaveLength(1);
    expect(readerStarts()[0]?.[1]).toMatchObject({
      args: { scene_text: expect.stringContaining("場面に戻って追記") },
    });
  });

  it("stops a pending scene read when the editor is rebound to a Phase", async () => {
    const resolveSettings = holdSettings();
    showDocument(SCENE);
    startLiveReaderComments();
    await addText("場面の追記");
    expect(invoke).toHaveBeenCalledWith("get_ai_settings", undefined);

    showDocument(PHASE);
    editor.commands.setContent("<p>Phase の本文</p>", { emitUpdate: false });
    resolveSettings();
    await vi.advanceTimersByTimeAsync(0);
    expect(readerStarts()).toHaveLength(0);
  });
});

/**
 * 生成中・差分表示中の段落内並べ替え（Alt+Shift）を、インライン AI の始まりと終わりの組み合わせで、
 * 実 EditorPane・実 Chromium で確かめる。
 *
 * 生成中・差分表示中（エラーを含む）は、この画面で並べ替えを始めない。ドラッグも、並べ替えの履歴の
 * 記録も始まらない。生成を始める時点で Alt+Shift の並べ替えが進んでいれば、今の順で確定してから
 * 生成を始める。検査する点:
 *   (a) 利用者の文字が減らない（生成文の字は利用者の文と字の集合を分け、字の並びで比べる）
 *   (b) 生成中・差分表示中は並べ替えが始まらず、順は変わらない
 *   (c) 生成を始める前に進んでいた並べ替えは、確定した順のまま残る
 * 対照（AI なしのドラッグ）は順を変え、離した後も残る。
 * 生成 API の境界（generateInlineAi）だけ mock し、chunk・完了・失敗・中止は手で進める。
 * 末尾の試験は、段落内の並べ替えの入口（文の入れ替えのコマンド 2 つと、横書きの Alt+Shift+矢印）も、
 * 生成中は入れ替えず、文節の切り分けも頼まないことを確かめる。
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import { isAiFeatureBlockedByPolicy } from "@/features/ai-policy/policyGuard";
import { isWriteRestrictedByLicense } from "@/features/license/gate";
import { isEditorViewReady } from "@/features/editor/isEditorViewReady";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { EditorPane } from "../EditorPane";
import { _resetRetainedEditorRecoveryDraftsForTests } from "../editorSaveRegistry";
import { useEditorStore } from "../editorStore";
import {
  clearBunsetsuCache,
  getBunsetsuUnitsForText,
} from "../reorder/bunsetsuSegmenter";
import { useReorderModifierStore } from "../reorder/reorderModifierStore";
import { reorderUiKey } from "../reorder/reorderUiKey";
import { useTabStore } from "../tabStore";
import { useLicenseStore } from "@/features/license/store";
import { useInlineAiStore } from "./inlineAiStore";

const { generateInlineAi } = vi.hoisted(() => ({
  generateInlineAi: vi.fn(),
}));
vi.mock("./inlineAiApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./inlineAiApi")>()),
  generateInlineAi,
}));
vi.mock("@/features/settings/hooks/useEditorSettings", async (original) => {
  const actual =
    await original<
      typeof import("@/features/settings/hooks/useEditorSettings")
    >();
  return {
    ...actual,
    useEditorSettings: () => ({
      ...actual.useEditorSettings(),
      autoSaveDelay: 60_000,
    }),
  };
});

// ── 文の並び（利用者の文は 3 文。並べ替えで 2 文目が末尾へ動く）──
const SENTENCE_A = "一文目です。";
const SENTENCE_B = "二文目は長めの文です。";
const SENTENCE_C = "三文目。";
const USER_TEXT = SENTENCE_A + SENTENCE_B + SENTENCE_C;
const USER_REORDERED = SENTENCE_A + SENTENCE_C + SENTENCE_B;
// 生成文は利用者の文と字集合を分ける（字の増減を字数と字の並びで見分けられるように）。
const GEN_CHUNK_1 = "甲乙丙";
const GEN_CHUNK_2 = "丁戊己";
const GEN_CHARS = /[甲乙丙丁戊己]/g;
const projectId = "project-reorder-guard";
const sceneId = "scene-reorder-guard";
const initialContent = JSON.stringify({
  type: "doc",
  content: [
    { type: "paragraph", content: [{ type: "text", text: USER_TEXT }] },
  ],
});

// ── 生成 API の手動制御 ──
type Generation = {
  onChunk: (chunk: string) => void;
  finish: () => void;
  fail: (message: string) => void;
};
let generation: Generation | null = null;
// grimodex の bridge に頼んだ command の名前（試験の中で数える）。
const grimodexCommands: string[] = [];

function startFakeGeneration() {
  generateInlineAi.mockImplementation(
    (
      _command,
      _context,
      onChunk: (chunk: string) => void,
      signal?: AbortSignal,
    ) =>
      new Promise((resolve, reject) => {
        const settle = (stopReason: string) =>
          resolve({
            text: "",
            model: "test-model",
            stopReason,
            promptText: "",
          });
        // 実 API と同じく、中止は例外にせず stopped で返す。
        signal?.addEventListener("abort", () => settle("stopped"));
        generation = {
          onChunk,
          finish: () => settle("end"),
          fail: (message) => reject(new Error(message)),
        };
      }),
  );
}

function stubGrimodex() {
  vi.stubGlobal("grimodex", {
    shell: "electron",
    invoke: async (command: string, args?: Record<string, unknown>) => {
      grimodexCommands.push(command);
      if (command === "db_execute") {
        const sql = String(args?.sql ?? "");
        if (
          sql.includes('from "tree_nodes"') &&
          (args?.params as unknown[])[0] === sceneId
        ) {
          if (sql.startsWith('select "version" from'))
            return { ok: true, value: { rows: [[0]] } };
          if (
            sql.startsWith(
              'select "content", "unplaced_beats_doc", "project_id", "version"',
            )
          )
            return {
              ok: true,
              value: { rows: [[initialContent, "[]", projectId, 0]] },
            };
          if (
            sql.startsWith(
              'select "version", "content", "unplaced_beats_doc", "source_uri", "updated_at"',
            )
          )
            return {
              ok: true,
              value: {
                rows: [
                  [0, initialContent, "[]", null, "2026-12-22T00:00:00.000Z"],
                ],
              },
            };
          if (sql.startsWith('select "id", "node_type", "context_mode"'))
            return { ok: true, value: { rows: [[sceneId, "scene", null]] } };
        }
        return { ok: true, value: { rows: [] } };
      }
      if (command === "save_scene_body_bundle")
        return {
          ok: true,
          value: {
            contentVersion: 1,
            contentUpdatedAt: "2026-12-22T00:00:01.000Z",
            placedBeatPreview: null,
            unplacedBeatPreview: null,
            foreshadowRows: [],
            dbTransactionCount: 1,
          },
        };
      // 文節の切り分けは、空の結果だと先読みが取り直しを続けるので、段落全体を 1 つの文節として返す。
      if (command === "segment_bunsetsu") {
        const text = String(args?.text ?? "");
        return {
          ok: true,
          value: text ? [{ start: 0, end: text.length, surface: text }] : [],
        };
      }
      return {
        ok: true,
        value:
          command === "list_annotations_for_scene" ? { annotations: [] } : [],
      };
    },
  });
}

/** 実 EditorPane を開き、本文が読み込まれ、末尾にキャレットがある状態で返す。 */
async function openScene() {
  await i18next.changeLanguage("ja");
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: "/reorder-guard.gdx", openRevision: 1 });
  // 許可の利用方針は「現在の作品」に入れるので、作品を公開した後に置く。
  seedWritableProject();
  const scene = makeNodeData({ id: sceneId, projectId });
  useTreeStore.setState({
    projectId,
    nodes: [scene],
    scenes: [scene],
    activeSceneId: scene.id,
  });
  useTabStore.getState().openPinned(scene.id);
  stubGrimodex();
  const pane = render(
    <EditorPane
      nodeId={scene.id}
      contentType="scene"
      groupIndex={0}
      inputProjectionAuthority="standalone"
      onFocus={() => {}}
    />,
  );
  await waitFor(() =>
    expect(useEditorStore.getState().editor?.state.doc.textContent).toBe(
      USER_TEXT,
    ),
  );
  const editor = useEditorStore.getState().editor!;
  editor.commands.focus("end");
  return { editor, pane };
}

// ── 本文の読み取り ──
const bodyText = (editor: Editor) => editor.state.doc.textContent;
const userText = (editor: Editor) => bodyText(editor).replace(GEN_CHARS, "");
const genChars = (editor: Editor) =>
  (bodyText(editor).match(GEN_CHARS) ?? []).length;
const sortedChars = (text: string) => [...text].sort().join("");
const ai = () => useInlineAiStore.getState();

function posOf(editor: Editor, needle: string): number {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found >= 0 || !node.isText) return;
    const i = node.text!.indexOf(needle);
    if (i >= 0) found = pos + i;
  });
  if (found < 0) throw new Error(`本文に「${needle}」が無い`);
  return found;
}

// ── 入力の操作（座標は実レイアウトの値。マウスは MouseEvent を直接送る）──
type Point = { x: number; y: number };
function pointAt(editor: Editor, pos: number, side: "start" | "end"): Point {
  const c = editor.view.coordsAtPos(pos);
  return {
    x: side === "start" ? c.left + 2 : c.left - 1,
    y: (c.top + c.bottom) / 2,
  };
}
function mouse(
  type: "mousedown" | "mousemove" | "mouseup",
  p: Point,
): MouseEvent {
  return new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: p.x,
    clientY: p.y,
    button: 0,
    buttons: type === "mouseup" ? 0 : 1,
  });
}
const pressModifiers = () => userEvent.keyboard("{Alt>}{Shift>}");
const releaseModifiers = () => userEvent.keyboard("{/Shift}{/Alt}");
const pressEscape = () => userEvent.keyboard("{Escape}");

/** 2 文目を掴んで末尾へ動かす。mouseup は呼び手が送る（置く操作を分けるため）。 */
function dragSentenceBToEnd(editor: Editor): { drop: () => void } {
  const from = pointAt(editor, posOf(editor, "二"), "start");
  const to = pointAt(editor, editor.state.doc.content.size - 1, "end");
  editor.view.dom.dispatchEvent(mouse("mousedown", from));
  window.dispatchEvent(mouse("mousemove", to));
  return { drop: () => window.dispatchEvent(mouse("mouseup", to)) };
}

/** パレットを開く（Ctrl+Shift+Space）。入力に焦点が移るまで待つ。 */
async function openPalette() {
  await userEvent.keyboard("{Control>}{Shift>}[Space]{/Shift}{/Control}");
  const input = await screen.findByPlaceholderText(
    i18next.t("inlineAi.additionalPrompt"),
  );
  await waitFor(() => expect(input).toHaveFocus());
}

/** 生成を始める（パレットを開き、空の指示で Enter。既存の inline AI 試験と同じ経路）。 */
async function pressGenerate(editor: Editor) {
  editor.view.dom.focus();
  await openPalette();
  await userEvent.keyboard("{Enter}");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  if (generation === null)
    throw new Error(
      `生成が始まらない: status=${ai().status} error=${ai().error} quiescence=${canScheduleQuiescenceMutation()} policyBlocked=${isAiFeatureBlockedByPolicy("bodyWrite")} licenseRestricted=${isWriteRestrictedByLicense()} editable=${editor.isEditable} viewReady=${isEditorViewReady(editor)} focused=${editor.view.hasFocus()} sel=${editor.state.selection.from}`,
    );
}

type Form = "fail-before-drop" | "fail-after-drop" | "stop" | "discard";

/**
 * 形ごとの流れ（生成中・差分表示中・エラー中の Alt+Shift ドラッグは、並べ替えを始めない）。
 *  - fail-before-drop: 1 chunk → 生成失敗 → Alt+Shift → ドラッグ
 *  - fail-after-drop : 1 chunk → Alt+Shift → ドラッグ → 2 chunk → 生成失敗
 *  - stop            : 1 chunk → Alt+Shift → ドラッグ → 2 chunk → Esc（停止）
 *  - discard         : 2 chunk で完了（差分表示）→ Alt+Shift → ドラッグ
 * その後、releaseAfterEnd が false なら Alt+Shift を先に離し、Esc（破棄）で終える。
 */
async function runForm(form: Form, releaseAfterEnd: boolean) {
  const { editor } = await openScene();
  await pressGenerate(editor);
  if (form === "fail-before-drop") {
    generation!.onChunk(GEN_CHUNK_1);
    generation!.fail("生成に失敗");
    await waitFor(() => expect(ai().status).toBe("error"));
  } else if (form === "discard") {
    generation!.onChunk(GEN_CHUNK_1);
    generation!.onChunk(GEN_CHUNK_2);
    generation!.finish();
    await waitFor(() => expect(ai().status).toBe("diffShown"));
  } else {
    generation!.onChunk(GEN_CHUNK_1);
    await waitFor(() => expect(bodyText(editor)).toContain(GEN_CHUNK_1));
  }

  editor.view.dom.focus();
  await pressModifiers();
  await waitFor(() =>
    expect(useReorderModifierStore.getState().mode).toBe("altShift"),
  );
  // 生成中・差分表示中・エラー中は、並べ替えの履歴を始めず、つかめない。
  expect(
    reorderUiKey.getState(editor.state)?.historySession ?? null,
    "生成中・差分表示中・エラー中は並べ替えの履歴を始めない",
  ).toBeNull();
  const drag = dragSentenceBToEnd(editor);
  expect(
    reorderUiKey.getState(editor.state)?.drag ?? null,
    "生成中・差分表示中・エラー中はつかめない",
  ).toBeNull();
  drag.drop();
  expect(userText(editor), "生成中・差分表示中・エラー中は順が変わらない").toBe(
    USER_TEXT,
  );

  if (form === "fail-after-drop") {
    generation!.onChunk(GEN_CHUNK_2);
    generation!.fail("生成に失敗");
    await waitFor(() => expect(ai().status).toBe("error"));
  } else if (form === "stop") {
    generation!.onChunk(GEN_CHUNK_2);
    await pressEscape(); // 生成中の Esc = 停止（abortGeneration）
    await waitFor(() => expect(ai().status).toBe("diffShown"));
  }

  if (!releaseAfterEnd) await releaseModifiers();
  await pressEscape(); // 差分表示・エラーの Esc = 破棄（reject）
  await waitFor(() => expect(ai().status).toBe("idle"));
  if (releaseAfterEnd) await releaseModifiers();
  await waitFor(() =>
    expect(useReorderModifierStore.getState().mode).toBe("none"),
  );
  return editor;
}

afterEach(() => {
  cleanup();
  discardAllAutoSaves();
  _resetRetainedEditorRecoveryDraftsForTests();
  useInlineAiStore.getState().reset();
  useReorderModifierStore.getState().setMode("none");
  useLicenseStore.setState(useLicenseStore.getInitialState(), true);
  useTabStore.setState(useTabStore.getInitialState());
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  generation = null;
  grimodexCommands.length = 0;
  generateInlineAi.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("生成中・差分表示中の並べ替えと AI の終わり方（実 EditorPane）", () => {
  it("対照: AI なしの Alt+Shift ドラッグは順を変え、離した後も残る", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    editor.view.dom.focus();
    await pressModifiers();
    await waitFor(() =>
      expect(useReorderModifierStore.getState().mode).toBe("altShift"),
    );
    const drag = dragSentenceBToEnd(editor);
    expect(userText(editor)).toBe(USER_REORDERED);
    drag.drop();
    await releaseModifiers();
    await waitFor(() =>
      expect(useReorderModifierStore.getState().mode).toBe("none"),
    );
    expect(userText(editor)).toBe(USER_REORDERED);
    expect(genChars(editor)).toBe(0);
  });

  it.each<{ form: Form; releaseAfterEnd: boolean }>([
    { form: "fail-before-drop", releaseAfterEnd: false },
    { form: "fail-before-drop", releaseAfterEnd: true },
    { form: "fail-after-drop", releaseAfterEnd: false },
    { form: "fail-after-drop", releaseAfterEnd: true },
    { form: "stop", releaseAfterEnd: false },
    { form: "stop", releaseAfterEnd: true },
    { form: "discard", releaseAfterEnd: false },
    { form: "discard", releaseAfterEnd: true },
  ])(
    "形 $form・Alt+Shift を終わりの後に離す=$releaseAfterEnd のとき、並べ替えは始まらず順は変わらない",
    async ({ form, releaseAfterEnd }) => {
      startFakeGeneration();
      const editor = await runForm(form, releaseAfterEnd);
      // (a) 利用者の文字が減らない（字の集合）
      expect
        .soft(sortedChars(userText(editor)), "(a) 利用者の文字が減らない")
        .toBe(sortedChars(USER_TEXT));
      // (b) 並べ替えは始まらず、順は変わらない
      expect.soft(userText(editor), "(b) 順が変わらない").toBe(USER_TEXT);
    },
  );

  it("フォーカス無しの Alt+Shift（履歴の記録が始まらない）は、差分表示中に順を変えない", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    await pressGenerate(editor);
    generation!.onChunk(GEN_CHUNK_1);
    generation!.onChunk(GEN_CHUNK_2);
    generation!.finish();
    await waitFor(() => expect(ai().status).toBe("diffShown"));
    editor.view.dom.blur();
    await pressModifiers();
    await waitFor(() =>
      expect(useReorderModifierStore.getState().mode).toBe("altShift"),
    );
    expect(reorderUiKey.getState(editor.state)?.historySession ?? null).toBe(
      null,
    );
    dragSentenceBToEnd(editor).drop();
    expect(userText(editor)).toBe(USER_TEXT);
    await releaseModifiers();
    await pressEscape();
    await waitFor(() => expect(ai().status).toBe("idle"));
    expect(sortedChars(userText(editor))).toBe(sortedChars(USER_TEXT));
  });

  it("経路: 差分表示中にペインが外れる時も、並べ替えは始まらないので利用者の文字は減らない", async () => {
    startFakeGeneration();
    const { editor, pane } = await openScene();
    await pressGenerate(editor);
    generation!.onChunk(GEN_CHUNK_1);
    generation!.onChunk(GEN_CHUNK_2);
    generation!.finish();
    await waitFor(() => expect(ai().status).toBe("diffShown"));
    editor.view.dom.focus();
    await pressModifiers();
    await waitFor(() =>
      expect(useReorderModifierStore.getState().mode).toBe("altShift"),
    );
    dragSentenceBToEnd(editor).drop();
    expect(userText(editor)).toBe(USER_TEXT);
    pane.unmount();
    expect
      .soft(sortedChars(userText(editor)), "(a) 利用者の文字が減らない")
      .toBe(sortedChars(USER_TEXT));
    expect(genChars(editor)).toBe(0);
  });

  it("経路: 生成中に書込みが制限されても、並べ替えは始まらないので利用者の文字は減らない", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    await pressGenerate(editor);
    generation!.onChunk(GEN_CHUNK_1);
    await waitFor(() => expect(bodyText(editor)).toContain(GEN_CHUNK_1));
    editor.view.dom.focus();
    await pressModifiers();
    await waitFor(() =>
      expect(useReorderModifierStore.getState().mode).toBe("altShift"),
    );
    dragSentenceBToEnd(editor).drop();
    expect(userText(editor)).toBe(USER_TEXT);
    generation!.onChunk(GEN_CHUNK_2);
    useLicenseStore.setState({
      licensingEnabled: true,
      status: "trial_expired",
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect
      .soft(sortedChars(userText(editor)), "(a) 利用者の文字が減らない")
      .toBe(sortedChars(USER_TEXT));
  });

  it("生成を始める前に進んでいる Alt+Shift の並べ替えを、今の順で確定してから生成を始める", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    // パレットを開いてから Alt+Shift を押し、本文に焦点を移す。並べ替えの履歴はこの焦点で始まる。
    editor.view.dom.focus();
    await openPalette();
    await pressModifiers();
    await waitFor(() =>
      expect(useReorderModifierStore.getState().mode).toBe("altShift"),
    );
    editor.commands.focus("end");
    await waitFor(() =>
      expect(
        reorderUiKey.getState(editor.state)?.historySession,
        "前提: 並べ替えの履歴が始まる",
      ).toBeTruthy(),
    );
    dragSentenceBToEnd(editor).drop();
    expect(userText(editor), "前提: 押したままのドラッグで順が変わる").toBe(
      USER_REORDERED,
    );
    // 送信は▶をマウスで押す。Alt+Shift は押したままにする（キーボードの Ctrl は修飾キーの状態を変える）。
    await userEvent.click(screen.getByText("▶"));
    await waitFor(() => expect(generation).not.toBeNull());
    expect(
      useReorderModifierStore.getState().mode,
      "前提: Alt+Shift は押したまま",
    ).toBe("altShift");
    expect(
      reorderUiKey.getState(editor.state)?.historySession ?? null,
      "生成の開始の時点で履歴セッションは閉じている",
    ).toBeNull();
    expect(userText(editor), "(c) 確定した順が残る").toBe(USER_REORDERED);
    generation!.onChunk(GEN_CHUNK_1);
    generation!.finish();
    await waitFor(() => expect(ai().status).toBe("diffShown"));
    await releaseModifiers();
    await pressEscape();
    await waitFor(() => expect(ai().status).toBe("idle"));
    expect
      .soft(sortedChars(userText(editor)), "(a) 利用者の文字が減らない")
      .toBe(sortedChars(USER_REORDERED));
    expect
      .soft(userText(editor), "(c) 確定した順は終わった後も残る")
      .toBe(USER_REORDERED);
    expect(genChars(editor)).toBe(0);
  });
});

describe("段落内の並べ替えの入口（ParagraphReorderExtension）も、生成中は入れ替えない（実 EditorPane）", () => {
  it("入口・文の入れ替え上: 生成中はコマンドが入れ替えず false を返し、順は変わらない", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    await pressGenerate(editor);
    expect(ai().status).toBe("generating");
    // 2 文目（B）にキャレットを置くと、上へも下へも隣の文と入れ替えられる。
    editor.commands.setTextSelection(posOf(editor, "二") + 1);
    const swapped = editor.commands.swapUnitUpInner();
    expect(swapped, "生成中は文を入れ替えない").toBe(false);
    expect(userText(editor), "生成中は順が変わらない").toBe(USER_TEXT);
    expect(genChars(editor)).toBe(0);
  });

  it("入口・文の入れ替え下: 生成中はコマンドが入れ替えず false を返し、順は変わらない", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    await pressGenerate(editor);
    expect(ai().status).toBe("generating");
    editor.commands.setTextSelection(posOf(editor, "二") + 1);
    const swapped = editor.commands.swapUnitDownInner();
    expect(swapped, "生成中は文を入れ替えない").toBe(false);
    expect(userText(editor), "生成中は順が変わらない").toBe(USER_TEXT);
    expect(genChars(editor)).toBe(0);
  });

  it("入口・横書きの矢印キー: 生成中は文節の切り分けを頼まず、順は変わらない", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    editor.commands.setReorderGranularity("bunsetsu");
    await pressGenerate(editor);
    expect(ai().status).toBe("generating");
    editor.commands.setTextSelection(posOf(editor, "二") + 1);
    editor.view.dom.focus();
    // Alt+Shift を押したままにすると、文節の先読みが入り、この段落の文節が覚えられる。
    await userEvent.keyboard("{Alt>}{Shift>}");
    await waitFor(() =>
      expect(
        getBunsetsuUnitsForText(USER_TEXT),
        "前提: 先読みが済む",
      ).not.toBeNull(),
    );
    // 覚えを空にしてから矢印を押し、矢印の入口だけで文節の切り分けを頼むかを数える。
    clearBunsetsuCache();
    grimodexCommands.length = 0;
    await userEvent.keyboard("{ArrowRight}");
    // 文節の切り分けは非同期に頼まれうるので、少し待ってから数える。
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(
      grimodexCommands.filter((command) => command === "segment_bunsetsu"),
      "生成中は文節の切り分けを頼まない",
    ).toEqual([]);
    expect(userText(editor), "生成中は順が変わらない").toBe(USER_TEXT);
    await userEvent.keyboard("{/Shift}{/Alt}");
  });
});

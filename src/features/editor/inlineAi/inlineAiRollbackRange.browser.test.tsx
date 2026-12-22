/**
 * インライン AI の生成文の範囲が、画面から外れる時・書込みが制限される時に本文と
 * 一致しない場合の振る舞いを、実 EditorPane・実 Chromium で確かめる。
 *
 * 検査する点:
 *   - 範囲が本文と一致しない時は、利用者の文字を 1 字も減らさない。
 *   - 残る生成文には AI の印を付け、付けられない時は「不明」にして人の文にしない。
 *   - 画面から外れる時は知らせない。書込みが制限される時は、反映を止めた知らせを出す。
 *   - 範囲が一致する時は、生成文を取り除く。
 * 生成 API の境界（generateInlineAi）だけ mock し、chunk・完了は手で進める。
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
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
import { useTabStore } from "../tabStore";
import { useLicenseStore } from "@/features/license/store";
import { useInlineAiStore } from "./inlineAiStore";
import { getInlineAiCommands } from "./inlineAiCommands";
import {
  type InlineAiProjectionAuthority,
  rollbackInlineAiSession,
} from "./useInlineAiDiff";

const REWRITE_COMMAND = getInlineAiCommands().find(
  (cmd) => cmd.id === "rewrite",
)!;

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

// ── 文の並び（利用者の文は 3 文）──
const SENTENCE_A = "一文目です。";
const SENTENCE_B = "二文目は長めの文です。";
const SENTENCE_C = "三文目。";
const USER_TEXT = SENTENCE_A + SENTENCE_B + SENTENCE_C;
// 生成文は利用者の文と字集合を分ける（字の増減を字数と字の並びで見分けられるように）。
const GEN_CHUNK_1 = "甲乙丙";
const GEN_CHUNK_2 = "丁戊己";
const GEN_CHARS = /[甲乙丙丁戊己]/g;
// 画面の外からの書込みで入れる字（生成文の位置を動かす）。
const OUTSIDE = "外";
const projectId = "project-rollback-range";
const sceneId = "scene-rollback-range";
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
  setCurrentWorkspaceIdentity({
    path: "/rollback-range.gdx",
    openRevision: 1,
  });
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

/** 位置の字に付いている帰属（source）。印が無ければ undefined。 */
function authorshipAt(editor: Editor, pos: number): string | undefined {
  const mark = editor.state.doc
    .nodeAt(pos)
    ?.marks.find((m) => m.type.name === "authorship");
  return mark?.attrs.source as string | undefined;
}

/** 帰属が source の字を本文の順に集める。 */
function markedText(editor: Editor, source: string): string {
  let out = "";
  editor.state.doc.descendants((node) => {
    if (!node.isText) return;
    const mark = node.marks.find((m) => m.type.name === "authorship");
    if (mark?.attrs.source === source) out += node.text;
  });
  return out;
}

/**
 * 画面の外からの書込み（履歴に残さない。生成中・差分表示中も filter を通る）。
 * 生成文の位置を動かし、範囲が本文と一致しない状態を作る。
 */
function writeOutside(editor: Editor, pos: number) {
  editor.view.dispatch(
    editor.state.tr.insertText(OUTSIDE, pos).setMeta("addToHistory", false),
  );
}

/** 生成を始める（Ctrl+Shift+Space → 空の指示で Enter。既存の inline AI 試験と同じ経路）。 */
async function pressGenerate(editor: Editor) {
  editor.view.dom.focus();
  await userEvent.keyboard("{Control>}{Shift>}[Space]{/Shift}{/Control}");
  const input = await screen.findByPlaceholderText(
    i18next.t("inlineAi.additionalPrompt"),
  );
  await waitFor(() => expect(input).toHaveFocus());
  await userEvent.keyboard("{Enter}");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  if (generation === null)
    throw new Error(
      `生成が始まらない: status=${ai().status} error=${ai().error} quiescence=${canScheduleQuiescenceMutation()} policyBlocked=${isAiFeatureBlockedByPolicy("bodyWrite")} licenseRestricted=${isWriteRestrictedByLicense()} editable=${editor.isEditable} viewReady=${isEditorViewReady(editor)} focused=${editor.view.hasFocus()} sel=${editor.state.selection.from}`,
    );
}

afterEach(() => {
  cleanup();
  discardAllAutoSaves();
  _resetRetainedEditorRecoveryDraftsForTests();
  useInlineAiStore.getState().reset();
  useLicenseStore.setState(useLicenseStore.getInitialState(), true);
  useTabStore.setState(useTabStore.getInitialState());
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  generation = null;
  generateInlineAi.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("生成文の範囲が本文と一致しない時の閉じ方（実 EditorPane）", () => {
  it("範囲が一致する時は、画面から外れても生成文を取り除く", async () => {
    startFakeGeneration();
    const { editor, pane } = await openScene();
    await pressGenerate(editor);
    generation!.onChunk(GEN_CHUNK_1);
    generation!.onChunk(GEN_CHUNK_2);
    generation!.finish();
    await waitFor(() => expect(ai().status).toBe("diffShown"));
    pane.unmount();
    expect(userText(editor)).toBe(USER_TEXT);
    expect(genChars(editor)).toBe(0);
  });

  it("画面から外れる時、範囲が一致しなければ本文を変えず、生成文に AI の印を付け、知らせない", async () => {
    startFakeGeneration();
    const { editor, pane } = await openScene();
    const warn = vi.spyOn(toast, "warning");
    await pressGenerate(editor);
    generation!.onChunk(GEN_CHUNK_1);
    generation!.onChunk(GEN_CHUNK_2);
    generation!.finish();
    await waitFor(() => expect(ai().status).toBe("diffShown"));
    writeOutside(editor, 1);
    pane.unmount();
    expect(sortedChars(userText(editor))).toBe(
      sortedChars(USER_TEXT + OUTSIDE),
    );
    expect(genChars(editor)).toBe(GEN_CHUNK_1.length + GEN_CHUNK_2.length);
    expect(markedText(editor, "ai")).toBe(GEN_CHUNK_1 + GEN_CHUNK_2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("生成中に書込みが制限され、範囲が一致しなければ本文を変えず、AI の印を付けて知らせる", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    const warn = vi.spyOn(toast, "warning");
    await pressGenerate(editor);
    generation!.onChunk(GEN_CHUNK_1);
    await waitFor(() => expect(bodyText(editor)).toContain(GEN_CHUNK_1));
    writeOutside(editor, 1);
    useLicenseStore.setState({
      licensingEnabled: true,
      status: "trial_expired",
    });
    await waitFor(() => expect(ai().status).toBe("idle"));
    expect(sortedChars(userText(editor))).toBe(
      sortedChars(USER_TEXT + OUTSIDE),
    );
    expect(genChars(editor)).toBe(GEN_CHUNK_1.length);
    expect(markedText(editor, "ai")).toBe(GEN_CHUNK_1);
    expect(warn).toHaveBeenCalledWith(i18next.t("inlineAi.driftStopped"));
  });

  it("生成文が途中で分かれた時は、AI の印を付けられないので印を「不明」にし、人の文にしない", async () => {
    startFakeGeneration();
    const { editor, pane } = await openScene();
    await pressGenerate(editor);
    generation!.onChunk(GEN_CHUNK_1);
    await waitFor(() => expect(bodyText(editor)).toContain(GEN_CHUNK_1));
    // 生成文の真ん中へ画面の外からの字を入れ、生成文を分けておく。
    writeOutside(editor, posOf(editor, GEN_CHUNK_1[1]!));
    pane.unmount();
    expect(sortedChars(userText(editor))).toBe(
      sortedChars(USER_TEXT + OUTSIDE),
    );
    expect(genChars(editor)).toBe(GEN_CHUNK_1.length);
    for (const ch of GEN_CHUNK_1) {
      expect(authorshipAt(editor, posOf(editor, ch))).toBe("unknown");
    }
  });
});

describe("全選択（Ctrl+A）の置換で、生成文を文書の末尾に入れる時（実 EditorPane）", () => {
  // 全選択の範囲は本文の全体なので、生成文は元の段落の後ろに入る（段落の外への挿入）。
  async function generateOverSelectAll(editor: Editor) {
    editor.view.dom.focus();
    await userEvent.keyboard("{Control>}a{/Control}");
    expect(editor.state.selection.from, "前提: 全選択").toBe(0);
    expect(editor.state.selection.to, "前提: 全選択").toBe(
      editor.state.doc.content.size,
    );
    // 置換の指示（書き直し）を選び、送信の ▶ をマウスで押す（既定の指示は挿入の種類）。
    await userEvent.keyboard("{Control>}{Shift>}[Space]{/Shift}{/Control}");
    await screen.findByPlaceholderText(i18next.t("inlineAi.additionalPrompt"));
    await userEvent.click(
      screen.getByRole("button", { name: REWRITE_COMMAND.label }),
    );
    await userEvent.click(screen.getByText("▶"));
    await waitFor(() => expect(generation).not.toBeNull());
    expect(ai().mode, "前提: 置換で始まる").toBe("replace");
    generation!.onChunk(GEN_CHUNK_1);
    generation!.onChunk(GEN_CHUNK_2);
    generation!.finish();
    await waitFor(() => expect(ai().status).toBe("diffShown"));
  }

  it("2 つ目の chunk も 1 つ目の後ろに続き、生成文は 1 つの段落の中で続く", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    await generateOverSelectAll(editor);
    expect(bodyText(editor), "生成文は続けて入る").toBe(
      USER_TEXT + GEN_CHUNK_1 + GEN_CHUNK_2,
    );
    expect(editor.state.doc.childCount, "生成文は 1 つの段落").toBe(2);
    const range = ai().generatedRange!;
    expect(
      editor.state.doc.textBetween(range.from, range.to, "", ""),
      "範囲は生成文と一致する",
    ).toBe(GEN_CHUNK_1 + GEN_CHUNK_2);
  });

  it("破棄（Esc）で、本文は元の文だけになり、空の段落は残らない", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    await generateOverSelectAll(editor);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(ai().status).toBe("idle"));
    expect(bodyText(editor)).toBe(USER_TEXT);
    expect(editor.state.doc.childCount).toBe(1);
  });

  it("採用（Tab）で、置換の元の文は取り除かれ、生成文だけが AI の印で残る", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    await generateOverSelectAll(editor);
    await userEvent.keyboard("{Tab}");
    await waitFor(() => expect(ai().status).toBe("idle"));
    expect(bodyText(editor)).toBe(GEN_CHUNK_1 + GEN_CHUNK_2);
    expect(markedText(editor, "ai")).toBe(GEN_CHUNK_1 + GEN_CHUNK_2);
    expect(editor.state.doc.childCount).toBe(1);
  });

  it("生成文が範囲とずれた時、段落の外から始まる範囲でも、生成文の字だけに不明の印が付き、元の文は変わらない", async () => {
    startFakeGeneration();
    const { editor, pane } = await openScene();
    await generateOverSelectAll(editor);
    // 生成文の真ん中へ画面の外からの字を入れ、生成文を分けておく。
    writeOutside(editor, posOf(editor, GEN_CHUNK_1[1]!));
    pane.unmount();
    expect(sortedChars(userText(editor))).toBe(
      sortedChars(USER_TEXT + OUTSIDE),
    );
    expect(genChars(editor)).toBe(GEN_CHUNK_1.length + GEN_CHUNK_2.length);
    for (const ch of GEN_CHUNK_1 + GEN_CHUNK_2) {
      expect(authorshipAt(editor, posOf(editor, ch))).toBe("unknown");
    }
    expect(authorshipAt(editor, posOf(editor, "一"))).toBeUndefined();
  });
});

describe("範囲が一致しない時の知らせは、印を付けた時だけ（実 EditorPane）", () => {
  it("印を付けた時は、破棄（Esc）で知らせる", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    await pressGenerate(editor);
    generation!.onChunk(GEN_CHUNK_1);
    generation!.onChunk(GEN_CHUNK_2);
    generation!.finish();
    await waitFor(() => expect(ai().status).toBe("diffShown"));
    writeOutside(editor, posOf(editor, GEN_CHUNK_1[1]!));
    const warn = vi.spyOn(toast, "warning");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(ai().status).toBe("idle"));
    expect(genChars(editor)).toBe(GEN_CHUNK_1.length + GEN_CHUNK_2.length);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("投影が今の文書と合わず、印を付けられない時の巻き戻しは、知らせない", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    await pressGenerate(editor);
    generation!.onChunk(GEN_CHUNK_1);
    generation!.onChunk(GEN_CHUNK_2);
    generation!.finish();
    await waitFor(() => expect(ai().status).toBe("diffShown"));
    writeOutside(editor, posOf(editor, GEN_CHUNK_1[1]!));
    const sessionId = ai().sessionId;
    // 投影の鍵が今の文書と違うので、印は付けられない（生成文は残り、印は無いまま）。
    const projection = {
      keyRef: { current: "another-projection" },
      readyRef: { current: true },
    } as unknown as InlineAiProjectionAuthority;
    const warn = vi.spyOn(toast, "warning");
    rollbackInlineAiSession(editor, projection, sessionId, { leaving: false });
    expect(warn).not.toHaveBeenCalled();
    expect(genChars(editor)).toBe(GEN_CHUNK_1.length + GEN_CHUNK_2.length);
    expect(
      authorshipAt(editor, posOf(editor, GEN_CHUNK_1[0]!)),
    ).toBeUndefined();
    warn.mockRestore();
  });

  it("投影が今の文書と合う時の巻き戻しは、印を付けて知らせる", async () => {
    startFakeGeneration();
    const { editor } = await openScene();
    await pressGenerate(editor);
    generation!.onChunk(GEN_CHUNK_1);
    generation!.onChunk(GEN_CHUNK_2);
    generation!.finish();
    await waitFor(() => expect(ai().status).toBe("diffShown"));
    writeOutside(editor, posOf(editor, GEN_CHUNK_1[1]!));
    const sessionId = ai().sessionId;
    const projection = {
      keyRef: { current: ai().projectionKey },
      readyRef: { current: true },
    } as unknown as InlineAiProjectionAuthority;
    const warn = vi.spyOn(toast, "warning");
    rollbackInlineAiSession(editor, projection, sessionId, { leaving: false });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(authorshipAt(editor, posOf(editor, GEN_CHUNK_1[0]!))).toBe(
      "unknown",
    );
    warn.mockRestore();
  });
});

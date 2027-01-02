import type { Editor, JSONContent } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { encodeDocumentKey } from "@/features/editor/document/documentKey";
import { useEditorStore } from "@/features/editor/editorStore";
import { getEditorDocumentKey } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { useLinearEditorStore } from "@/features/editor/linearEditorStore";
import { isEditorComposing } from "@/features/editor/pendingForeshadowRefresh";
import { buildOffsetMap, strRangeToPm } from "@/features/editor/offsetMap";
import { guardInlineAiPending } from "@/features/editor/inlineAi/pendingGuard";
import {
  applyAutoResolvedTypos,
  collectTypoAnnotationsResolvedByFix,
} from "@/features/post-effect/autoResolveOnLintFix";
import type { Diagnostic } from "./types";
import { useLintStore } from "./lintStore";
import { completedProjectScan, useLintProjectStore } from "./lintProjectStore";
import { runLintNow } from "./useLinter";

/**
 * lintActions.ts — lint diagnostic への操作（ジャンプ / Fix 適用 / 一括 Fix）を
 * 校閲トリアージ（kouetsu/triage）から呼ぶ共有モジュール。
 * - Fix は inline AI pending 中はガードで no-op
 * - Fix 前の doc で typo annotation の auto-resolve 候補を収集（適用後は
 *   textSnapshot がずれ resolveAnnotationRange が orphan になるため）
 * - Fix により lint 無効化 directive が消えた場合は通知
 * - 適用後は現在シーンを再 lint
 */

/** diagnostic の範囲を選択してスクロールする（現在シーンの doc 前提）。 */
export function jumpToDiagnostic(editor: Editor, d: Diagnostic): void {
  const map = buildOffsetMap(editor.state.doc);
  const range = strRangeToPm(map, d.range);
  if (!range) return;
  const { from, to } = range;
  editor.chain().focus().setTextSelection({ from, to }).scrollIntoView().run();
}

/** 単一 Fix を適用する。 */
export function applyLintFix(
  editor: Editor | null,
  sceneId: string | null,
  d: Diagnostic,
): boolean {
  return applyFixes(editor, sceneId, [d], false);
}

/**
 * 一括 Fix。range.start 降順で 1 transaction に畳む（先頭側のオフセットが
 * 後続の置換でずれないように）。
 */
export function applyAllLintFixes(
  editor: Editor,
  sceneId: string | null,
  diagnostics: Diagnostic[],
): void {
  applyFixes(editor, sceneId, diagnostics, true);
}

function ownsScene(editor: Editor, sceneId: string): boolean {
  // タブの切替先ではなく、実際に読み込まれた本文を照合する。縦並びは場面別の登録を使う。
  const key = getEditorDocumentKey(editor);
  if (!key)
    return useLinearEditorStore.getState().editorsById[sceneId] === editor;
  return (
    key ===
      encodeDocumentKey({ kind: "tree", id: sceneId, storage: "database" }) ||
    key === encodeDocumentKey({ kind: "tree", id: sceneId, storage: "file" })
  );
}

function replacementFailed(
  description = i18next.t("kouetsu.typo.replacementFailedDesc"),
): false {
  toast.error(i18next.t("kouetsu.typo.replacementFailed"), { description });
  return false;
}

/** 走査時の文字列と照合し、読みを残せる場合だけ置換内容を返す。 */
function checkedReplacement(
  doc: ProseMirrorNode,
  from: number,
  to: number,
  expected: string,
  replacement: string,
): string | JSONContent[] | null {
  const atoms: { node: ProseMirrorNode; text: string }[] = [];
  const actual = doc.textBetween(from, to, "\n", (node) => {
    const name = node.type.name;
    if (name !== "ruby" && name !== "hardBreak") return "\ufffc";
    const text = name === "ruby" ? node.attrs.base : "\n";
    atoms.push({ node, text });
    return text;
  });
  if (actual !== expected) return null;
  if (!atoms.length) return replacement;
  // ルビのない改行をまたぐ置換は従来どおり行わない。
  if (
    !atoms.some(({ node }) => node.type.name === "ruby") ||
    !replacement ||
    !doc.resolve(from).sameParent(doc.resolve(to))
  )
    return null;

  // ルビ以外の印（太字・傍点・コメント・出典など）が範囲に 1 つでもあれば断る。
  // 新しい文字の部品には印を付けないため、印ごと消えるのを防ぐ。
  let marked = false;
  doc.nodesBetween(from, to, (node) => {
    if (node.isText && node.marks.length > 0) marked = true;
    return !marked;
  });
  if (marked) return null;
  // 親文字の文字は変えない。読みを残したまま語を変えると、読みの持ち主が変わるため。
  const content: JSONContent[] = [];
  let cursor = 0;
  for (const { node, text } of atoms) {
    const at = replacement.indexOf(text, cursor);
    if (
      at < 0 ||
      (node.type.name === "ruby" && at !== replacement.lastIndexOf(text))
    )
      return null;
    if (cursor < at)
      content.push({ type: "text", text: replacement.slice(cursor, at) });
    content.push(node.toJSON());
    cursor = at + text.length;
  }
  if (cursor < replacement.length)
    content.push({ type: "text", text: replacement.slice(cursor) });
  // 改行をテキストノードに変えず、元の hardBreak のまま残す。
  if (content.some(({ text }) => text && /[\r\n]/.test(text))) return null;
  return content;
}

function applyFixes(
  editor: Editor | null,
  sceneId: string | null,
  diagnostics: Diagnostic[],
  bulk: boolean,
): boolean {
  if (guardInlineAiPending()) return false;
  if (
    !sceneId ||
    !editor ||
    editor.isDestroyed ||
    !editor.isEditable ||
    !ownsScene(editor, sceneId) ||
    isEditorComposing(editor)
  )
    return replacementFailed();
  const live = useLintStore.getState();
  const project = useLintProjectStore.getState();
  const scanned = completedProjectScan(project)?.find(
    (scene) => scene.sceneId === sceneId,
  );
  const doc = editor.state.doc;
  const map = buildOffsetMap(doc);
  const sceneText = map.blocks.map((block) => block.text).join("\n");
  // 同じ位置に同じ文字が残っていても、検査時の全文と診断が一致しなければ使わない。
  const liveDiagnostics =
    live.currentSceneId === sceneId && live.lastSceneText === sceneText
      ? live.diagnostics
      : [];
  const scannedDiagnostics =
    scanned?.sceneText === sceneText ? scanned.diagnostics : [];
  const fixes = [];
  let partialRuby = false;
  for (const diag of diagnostics) {
    if (!diag.fix) continue;
    if (!liveDiagnostics.includes(diag) && !scannedDiagnostics.includes(diag))
      return replacementFailed();
    const {
      range: { start, end },
      replacement,
    } = diag.fix;
    if (start < 0 || end < start || end > sceneText.length)
      return replacementFailed();
    const range = strRangeToPm(map, diag.fix.range);
    if (!range || range.from > range.to || range.to > doc.content.size)
      return replacementFailed();
    if (range.partialRuby || strRangeToPm(map, diag.range)?.partialRuby) {
      partialRuby = true;
      continue;
    }
    const { from, to } = range;
    const content = checkedReplacement(
      doc,
      from,
      to,
      sceneText.slice(start, end),
      replacement,
    );
    if (content === null) return replacementFailed();
    fixes.push({ from, to, replacement, content });
  }
  if (partialRuby) replacementFailed(i18next.t("lint.fix.partialRuby"));
  if (!fixes.length) return false;
  const beforeDisableCount = map.disables.length;
  const autoResolveIds: string[] = [];
  // キャレット位置への挿入も、直接の打鍵とは区別する。
  let chain = editor.chain().focus().setMeta("lintFix", true);
  fixes.sort((a, b) => b.from - a.from);
  let boundary = doc.content.size;
  for (const { from, to, replacement, content } of fixes) {
    // 一括修正で先に置換した文字を重ねて書き換えない。
    if (to > boundary) continue;
    boundary = from;
    autoResolveIds.push(
      ...collectTypoAnnotationsResolvedByFix(
        sceneId,
        doc,
        from,
        to,
        replacement,
      ),
    );
    chain = chain.insertContentAt({ from, to }, content);
  }
  if (!chain.run() || editor.state.doc === doc) return replacementFailed();
  project.invalidateScene(sceneId, project.owner);
  const afterDisableCount = buildOffsetMap(editor.state.doc).disables.length;
  const removed = beforeDisableCount - afterDisableCount;
  if (removed > 0) {
    useLintStore.getState().pushNotification(
      bulk
        ? i18next.t("lint.fix.disablesRemovedBulk", {
            count: removed,
            defaultValue:
              "一括 Fix 適用により {{count}} 件の Lint 無効化が削除されました",
          })
        : i18next.t("lint.fix.disablesRemoved", {
            count: removed,
            defaultValue:
              "Fix 適用により {{count}} 件の Lint 無効化が削除されました",
          }),
    );
  }
  if (autoResolveIds.length > 0) {
    void applyAutoResolvedTypos([...new Set(autoResolveIds)], editor, sceneId);
  }
  // ライブ校正は左の区画専用。右の修正結果で左の診断を上書きしない。
  if (editor !== useEditorStore.getState().rightEditor)
    void runLintNow(editor, sceneId);
  return true;
}

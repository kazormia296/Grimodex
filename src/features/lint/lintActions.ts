import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { encodeDocumentKey } from "@/features/editor/document/documentKey";
import { useEditorStore } from "@/features/editor/editorStore";
import { getEditorDocumentKey } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { useLinearEditorStore } from "@/features/editor/linearEditorStore";
import { isEditorComposing } from "@/features/editor/pendingForeshadowRefresh";
import { buildOffsetMap, strOffsetToPmPos } from "@/features/editor/offsetMap";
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
  const from = strOffsetToPmPos(map, d.range.start);
  const to = strOffsetToPmPos(map, d.range.end);
  if (from == null || to == null) return;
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

function replacementFailed(): false {
  toast.error(i18next.t("kouetsu.typo.replacementFailed"), {
    description: i18next.t("kouetsu.typo.replacementFailedDesc"),
  });
  return false;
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
    const from = strOffsetToPmPos(map, start);
    const to = strOffsetToPmPos(map, end);
    if (from == null || to == null || from > to || to > doc.content.size)
      return replacementFailed();
    if (
      start !== end &&
      doc.textBetween(from, to, "\n", "\ufffc") !== sceneText.slice(start, end)
    )
      return replacementFailed();
    fixes.push({ from, to, replacement });
  }
  if (!fixes.length) return false;
  const beforeDisableCount = map.disables.length;
  const autoResolveIds: string[] = [];
  let chain = editor.chain().focus();
  fixes.sort((a, b) => b.from - a.from);
  let boundary = doc.content.size;
  for (const { from, to, replacement } of fixes) {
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
    chain = chain.insertContentAt({ from, to }, replacement);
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

/**
 * Drop target × TrashItem subKind の組み合わせを restorer / 挿入処理に
 * ディスパッチする (設計書 §5-C のマトリクス)。
 *
 * 各パネルの `onDrop` から本ファイルのヘルパを呼び、`trashBinStore.pickup` の
 * `onRestore` コールバックに渡す。restorer が成功したら `pickup` 側で trash
 * から item を消す。
 *
 * 構造アイテム (scene/codex/snippet/sticky/foreshadow/grid-chapter) は元パネルへ
 * 復元、text-fragment は editor 系へのテキスト挿入のみを許可。text-fragment を
 * snippet/sticky に "化けさせる" cross-kind 変換は廃止 (孤児を作って文脈が
 * 失われるため)。
 */
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import type { RestoreOutcome } from "./restorers";
import { restoreStructuralTrashItem } from "./api";
import {
  LINE_BREAKS,
  reloadRestoredLinks,
  skippedLinkMessage,
} from "./restoreLinks";
import type { DropTarget, DropPoint } from "@/store/dropTargetRegistry";
import { getFocusedEditor } from "@/store/focusedContentEditorStore";
import { isEditorLockedByInlineAiPeer } from "@/features/editor/inlineAi/inlineAiPeerGuard";
import { insertTrashItemIntoEditor } from "./editorInsert";
import { getEditorDocumentKey } from "@/features/editor/inlineAi/editorDocumentRegistry";
import type { TrashItemData, TrashSubKind } from "./types";
import { useTreeStore } from "@/features/tree/treeStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { codexNamesForTrashInsert } from "./insertNames";
import { scheduleMentionBackfill } from "@/features/codex/mentionBackfill";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { useMapStore } from "@/features/map/mapStore";
import { getCurrentProjectId } from "@/features/project/projectStore";

/**
 * 受け入れ可否判定 (設計書 §5-C のマトリクス)。
 * パネル側の DropTarget.accepts はこの関数を呼ぶ。
 */
export function acceptsMatrix(
  targetKind: DropTarget["kind"],
  subKind: TrashSubKind,
): boolean {
  switch (targetKind) {
    case "scene-editor":
    case "codex-editor":
    case "snippet-editor":
      // エディタ本文はほぼ何でも受け取り (テキスト化して挿入)
      return true;
    case "scenes-panel":
      return subKind === "scene" || subKind === "grid-chapter";
    case "codex-panel":
      return subKind === "codex-entry";
    case "snippets-panel":
      return subKind === "snippet";
    case "map-panel":
      return subKind === "map-sticky";
    case "foreshadow-panel":
      return subKind === "foreshadow";
  }
}

/**
 * パネル側 onDrop から呼ぶ。restorers を呼んで結果を `pickup` 規約に整形する。
 * `dropPoint` はパネル座標系での drop 点 (Map の x/y 反映用)。
 */
export async function dispatchDrop(
  item: TrashItemData,
  target: DropTarget,
  dropPoint: DropPoint,
  projectId: string = getCurrentProjectId(),
): Promise<RestoreOutcome> {
  const { kind } = target;

  // Structural restore is one Native aggregate: domain rows, both ledgers,
  // Trash consumption, and the retry receipt commit or roll back together.
  const simpleStructuralRestore =
    (kind === "scenes-panel" &&
      (item.subKind === "scene" || item.subKind === "grid-chapter")) ||
    (kind === "codex-panel" && item.subKind === "codex-entry") ||
    (kind === "snippets-panel" && item.subKind === "snippet") ||
    (kind === "foreshadow-panel" && item.subKind === "foreshadow");
  const mapStructuralRestore =
    kind === "map-panel" && item.subKind === "map-sticky";
  if (
    (simpleStructuralRestore || mapStructuralRestore) &&
    item.projectId !== projectId
  ) {
    return {
      ok: false,
      reason: "rejected",
      message: "project changed",
    };
  }
  if (simpleStructuralRestore) {
    const restored = await restoreStructuralTrashItem(item, {});
    // 項目の名前と場面の本文のどちらが増えても、言及を走査して揃える。
    if (item.subKind === "codex-entry" || item.subKind === "scene") {
      scheduleMentionBackfill(projectId);
    }
    return { ok: true, ...restored };
  }
  if (mapStructuralRestore) {
    const restored = await restoreStructuralTrashItem(item, {
      // 開いている board に強制的に乗せる: 元 board が消えていたり、
      // 別 board を表示中でも、UI 上のドロップ先と一致させる。
      boardIdOverride: useMapStore.getState().activeBoardId ?? undefined,
      dropX: dropPoint.x,
      dropY: dropPoint.y,
    });
    return { ok: true, ...restored };
  }

  // text-fragment はパネルへの構造化復元はしない。エディタへの挿入か、
  // Popover のクリップボードコピーで取り出す前提 (設計判断: 文脈の切れた
  // 孤児 snippet/sticky を勝手に作るとどこへ戻ったか分からなくなるため)。

  // エディタ本文へのテキスト挿入 (設計書 §5-C)。
  // ドロップされた pane が保持する Editor を優先し (target.getEditor)、
  // 無ければ focusedContentEditorStore の現在フォーカスエディタにフォールバック。
  if (
    kind === "scene-editor" ||
    kind === "codex-editor" ||
    kind === "snippet-editor"
  ) {
    const editor = target.getEditor?.() ?? getFocusedEditor();
    if (!editor) {
      return {
        ok: false,
        reason: "no-target",
        message: "no editor available",
      };
    }
    if (isEditorLockedByInlineAiPeer(editor)) {
      return {
        ok: false,
        reason: "rejected",
        message: i18next.t("inlineAi.peerLocked"),
      };
    }
    // 言及の名前は AI へ渡す文字と同じ判定で決める（hidden・Phase・一覧の未読込を含む）。
    // 判定は非同期。待つ間に、同じエディタが別の場面（文書キー）や別の項目へ替わった、
    // 破棄された、または本文が変わったら、別の宛先・別の名前で入れないよう断る（本文は変えない）。
    const keyBefore = getEditorDocumentKey(editor);
    const docBefore = editor.state.doc;
    const names = await codexNamesForTrashInsert(item, editor);
    // 待つ間に AI の書き込みが始まったら、待つ前と同じ返しで断る（入る前にもう一度確かめる）。
    if (!editor.isDestroyed && isEditorLockedByInlineAiPeer(editor)) {
      return {
        ok: false,
        reason: "rejected",
        message: i18next.t("inlineAi.peerLocked"),
      };
    }
    if (
      editor.isDestroyed ||
      getEditorDocumentKey(editor) !== keyBefore ||
      editor.state.doc !== docBefore
    ) {
      return { ok: false, reason: "rejected" };
    }
    const inserted = insertTrashItemIntoEditor(editor, item, names);
    if (inserted === 0) {
      return {
        ok: false,
        reason: "rejected",
      };
    }
    // 挿入は副作用。新 ID は発行しないので previewText を識別子として返す。
    return { ok: true, newId: item.id, brokenLinks: [] };
  }

  return {
    ok: false,
    reason: "rejected",
    message: `no handler for ${kind} ← ${item.subKind}`,
  };
}

/**
 * 復元先パネルのストアを更新して即時反映させる。restorer は API を直接叩くだけで
 * Zustand ストアを触らないため、target.kind から該当ストアの reload を発火する。
 * editor 系は TipTap に直接挿入されるのでパネルリロードは不要。
 */
function refreshAfterRestore(target: DropTarget): void {
  switch (target.kind) {
    case "scenes-panel":
      void useSnippetStore.getState().loadEntries();
      void useTreeStore.getState().loadTree(getCurrentProjectId());
      return;
    case "codex-panel":
      void useTreeStore.getState().loadTree(getCurrentProjectId());
      void useCodexStore.getState().loadEntries();
      return;
    case "snippets-panel":
      void useSnippetStore.getState().loadEntries();
      return;
    case "map-panel":
      useMapStore.getState().bumpBoardDataVersion();
      return;
    case "foreshadow-panel": // 紐づけの一覧と一緒に再読込する。
      return;
    case "scene-editor":
    case "codex-editor":
    case "snippet-editor":
      return;
  }
}

/** Native の `brokenLinks` のうち、「AI から除外」に倒して戻したことを表すキー。 */
const HIDDEN_FALLBACK_LINKS: ReadonlySet<string> = new Set([
  "entryHidden",
  "phaseHidden",
]);

const DEDICATED_LINKS: ReadonlySet<string> = new Set([
  "linksNotSaved",
  "entryExcluded",
]);

// 本体の参照は別作品でも同じ印になるので、削除が確かな紐づけと区別する。
const FIELD_REASONS = new Map([
  ["chronicle", "unreadable"],
  ["aliases", "unreadable"],
  ["stickies", "unreadable"],
  ["phases", "unreadable"],
  ["folder", "notFound"],
  ["povCharacter", "notFound"],
  ["location", "notFound"],
  ["parent", "notFound"],
  ["category", "notFound"],
  ["phaseAnchor", "notFound"],
  ["sourceChatMessage", "notFound"],
  ["scene", "notFound"],
  ["payoffScene", "notFound"],
  ["phaseValues", "notRestored"],
  ["board", "notRestored"],
]);

export function notifyRestoreOutcome(
  result: RestoreOutcome,
  subKind?: TrashSubKind,
): void {
  if (!result.ok) {
    toast.error(
      i18next.t("trashBin.pickupFailed") +
        (result.message ? `: ${result.message}` : ""),
    );
    return;
  }
  toast.success(i18next.t("trashBin.pickupSuccess"));
  if (result.brokenLinks.includes("linksNotSaved")) {
    toast.warning(i18next.t("trashBin.linksNotSaved"));
  }
  if (result.brokenLinks.includes("entryExcluded")) {
    toast.warning(i18next.t("trashBin.restoredExcludedWarning"));
  }
  if (result.brokenLinks.some((link) => HIDDEN_FALLBACK_LINKS.has(link))) {
    toast.warning(i18next.t("trashBin.restoredHiddenWarning"));
  }
  const fields = [];
  const other = [];
  for (const link of result.brokenLinks) {
    if (DEDICATED_LINKS.has(link) || HIDDEN_FALLBACK_LINKS.has(link)) continue;
    const kind =
      link === "parent" && subKind === "grid-chapter" ? "folder" : link;
    const reason = FIELD_REASONS.get(kind);
    if (reason) fields.push({ kind, reason, count: 1 });
    else other.push(link);
  }
  const message = skippedLinkMessage([
    ...fields,
    ...(result.skippedLinks ?? []),
  ]);
  if (message) toast.warning(message, LINE_BREAKS);
  if (other.length) {
    toast.warning(
      i18next.t("trashBin.brokenLinkWarning") + ` (${other.join(", ")})`,
    );
  }
}

export async function pickupAndDispatch(
  item: TrashItemData,
  target: DropTarget,
  dropPoint: DropPoint,
): Promise<RestoreOutcome> {
  const result = await dispatchDrop(item, target, dropPoint);
  notifyRestoreOutcome(result, item.subKind);
  if (result.ok && item.projectId === getCurrentProjectId()) {
    refreshAfterRestore(target);
    if (
      (target.kind === "scenes-panel" && item.subKind === "scene") ||
      target.kind === "codex-panel" ||
      target.kind === "snippets-panel" ||
      target.kind === "foreshadow-panel"
    ) {
      const originalId =
        target.kind === "foreshadow-panel" &&
        item.payload &&
        "originalId" in item.payload &&
        item.payload.originalId;
      await reloadRestoredLinks(
        item.projectId,
        originalId ? { originalId, newId: result.newId } : undefined,
      );
    }
  }
  return result;
}

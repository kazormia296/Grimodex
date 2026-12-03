import type { DocumentWriteNotification } from "@/features/concurrency/documentWriteNotification";
import type { DocumentKey } from "@/features/editor/document/documentKey";
import type { RenameSourceKind } from "./detectOccurrences";

/**
 * 項目（codex_entries）の版を進める更新の種別。native は項目の集約で版を数え、要約・本文・
 * メモの 1 件ごとに +1 する。詳細値と関係ラベルは別の行・別の版なので含めない。
 */
const ENTRY_VERSIONED_KINDS: ReadonlySet<RenameSourceKind> = new Set([
  "codex-summary",
  "codex-content",
  "codex-notes",
]);

/**
 * 場面（tree_nodes）の版を進める更新の種別。本文・題・概要は同じ行の版を、1 件ごとに +1 する
 * （native `codex_rename_apply`）。題と概要はフォルダやノートにもあるので、nodeType では絞らない。
 */
const TREE_VERSIONED_KINDS: ReadonlySet<RenameSourceKind> = new Set([
  "scene-body",
  "node-title",
  "node-synopsis",
]);

export interface RenameWriteTarget {
  key: DocumentKey;
  notification: DocumentWriteNotification;
}

/**
 * 適用が書いた行のうち、開いている面（中央・詳細欄）へ知らせる対象を、重複なしで集める。
 * 項目の面、場面の面の順。forward／undo／redo は同じ行を書くので、どの向きの更新から集めてもよい。
 * `treeStorageOf` は場面の面の DocumentKey の storage（file-backed の場面は "file"）。
 */
export function collectRenameWriteTargets(
  updates: ReadonlyArray<{ kind: RenameSourceKind; refId: string }>,
  treeStorageOf: (id: string) => "database" | "file",
): RenameWriteTarget[] {
  const idsOf = (kinds: ReadonlySet<RenameSourceKind>) => [
    ...new Set(
      updates
        .filter((update) => kinds.has(update.kind))
        .map((update) => update.refId),
    ),
  ];
  return [
    ...idsOf(ENTRY_VERSIONED_KINDS).map((id) => ({
      key: { kind: "codex", id, phaseId: null } as const,
      notification: { domain: "codex", opType: "entry.update", entityId: id },
    })),
    ...idsOf(TREE_VERSIONED_KINDS).map((id) => ({
      key: { kind: "tree", id, storage: treeStorageOf(id) } as const,
      notification: { domain: "tree", opType: "node.update", entityId: id },
    })),
  ];
}

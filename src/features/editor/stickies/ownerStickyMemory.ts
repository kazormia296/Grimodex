import i18next from "i18next";
import { toast } from "sonner";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { createEditorSticky, listEditorStickies } from "./editorStickyApi";
import {
  reloadLoadedEditorStickies,
  settleEditorStickyMutations,
} from "./editorStickyStore";
import type { EditorSticky } from "./editorStickyTypes";

export type OwnerStickyKeys =
  | readonly DocumentKey[]
  | Promise<readonly DocumentKey[]>;

interface Remembered {
  keys: readonly DocumentKey[];
  /** 読めなかった時は null。古い一覧は使わない。 */
  stickies: EditorSticky[] | null;
  /** 削除時に読めない付箋があった。復元の後に知らせる。 */
  incomplete?: boolean;
}

/** 場面・note は、DB の本文と外部 file の本文で key が分かれる。両方を見る。 */
export function treeStickyKeys(nodeId: string): DocumentKey[] {
  return (["database", "file"] as const).map((storage) => ({
    kind: "tree",
    id: nodeId,
    storage,
  }));
}

export function snippetStickyKeys(snippetId: string): DocumentKey[] {
  return [{ kind: "snippet", id: snippetId }];
}

/** 戻した場面の外部 file の link が外れた時、付箋を DB の本文の側に移す。 */
export function toDatabaseTreeKey(key: DocumentKey): DocumentKey {
  return key.kind === "tree" ? { ...key, storage: "database" } : key;
}

function warn(message: string, error: unknown): void {
  debugLog.warn("editorSticky", message, errorDetail(error));
}

/**
 * 持ち主（場面・Codex の項目・snippet・出来事）の履歴が、削除の cascade で消える付箋を
 * memory に持ち、持ち主を戻した後に同じ id で作り直す。保存先は増やさない。
 *
 * `capture` は持ち主を **削除する操作の直前** だけで呼ぶ。削除しない操作の前に呼ぶと、
 * 利用者が自分で消した付箋が後の `restore` でよみがえる。
 * どちらも throw しない（持ち主の削除と復元を止めない）。
 */
export function createOwnerStickyMemory(projectId: string) {
  const authority = captureMutationAuthority(projectId, getCurrentProjectId);
  const remembered = new Map<string, Remembered>();

  async function capture(
    ownerId: string,
    documentKeys: OwnerStickyKeys,
  ): Promise<void> {
    let keys: readonly DocumentKey[] = [];
    try {
      keys = await documentKeys;
      const stickies: EditorSticky[] = [];
      for (const key of keys) {
        await settleEditorStickyMutations(projectId, key);
        stickies.push(...(await listEditorStickies(projectId, key)));
      }
      remembered.set(ownerId, { keys, stickies });
    } catch (error) {
      warn("stickies unreadable before delete", error);
      remembered.set(ownerId, { keys, stickies: null });
    }
  }

  /** 削除時の付箋と、準備時に読み込んだ文書のキーを両方保持する。 */
  function rememberDeleted(
    ownerId: string,
    stickies: EditorSticky[],
    incomplete?: boolean,
  ): void {
    const keys = remembered.get(ownerId)?.keys ?? [];
    remembered.set(ownerId, { keys, stickies, incomplete });
  }

  /**
   * 削除のために控えた付箋。ゴミ箱の記録に写すために使う。
   * 読めなかった時と `capture` していない時は空。
   */
  function captured(ownerId: string): readonly EditorSticky[] {
    return remembered.get(ownerId)?.stickies ?? [];
  }

  /** `remapKey` は、戻した後の持ち主が別の key で表示される時に渡す。 */
  async function restore(
    ownerId: string,
    remapKey: (key: DocumentKey) => DocumentKey = (key) => key,
  ): Promise<void> {
    const memory = remembered.get(ownerId);
    if (!memory || !isCurrentMutationAuthority(authority)) return;
    let failed = memory.stickies === null || memory.incomplete === true;

    const targets = new Map<
      string,
      { key: DocumentKey; stickies: EditorSticky[] }
    >();
    const target = (key: DocumentKey) => {
      const encoded = encodeDocumentKey(key);
      const found = targets.get(encoded) ?? { key, stickies: [] };
      targets.set(encoded, found);
      return found;
    };
    // 元の key も読み直す（移した後に、古い一覧が残らないように）。
    for (const key of memory.keys) {
      target(key);
      target(remapKey(key));
    }
    for (const sticky of memory.stickies ?? []) {
      target(remapKey(sticky.documentKey)).stickies.push(sticky);
    }

    for (const { key, stickies } of targets.values()) {
      try {
        if (stickies.length > 0) {
          const existing = new Set(
            (await listEditorStickies(projectId, key)).map((item) => item.id),
          );
          // 元の並びの順に 1 件ずつ作る。1 件の失敗で残りを止めない。
          for (const sticky of stickies) {
            if (existing.has(sticky.id)) continue;
            try {
              await createEditorSticky({
                projectId,
                documentKey: key,
                id: sticky.id,
                previousVersion: sticky.version,
                body: sticky.body,
                paletteId: sticky.paletteId,
                colorSlot: sticky.colorSlot,
                inlineOffset: sticky.inlineOffset,
                blockOffset: sticky.blockOffset,
                zIndex: sticky.zIndex,
              });
            } catch (error) {
              failed = true;
              warn("sticky not re-created", error);
            }
          }
        }
        await reloadLoadedEditorStickies(projectId, key);
      } catch (error) {
        failed = true;
        warn("stickies not restored", error);
      }
    }
    if (failed) toast.error(i18next.t("editor.stickyRestoreFailed"));
  }

  /** 直前の `capture` の後で、付箋が足されたか本文が変わったか。読めない時は throw する。 */
  async function changedSinceCapture(
    ownerId: string,
    documentKeys: OwnerStickyKeys,
  ): Promise<boolean> {
    const text = (sticky: EditorSticky) =>
      JSON.stringify([sticky.id, sticky.body]);
    const known = new Set(captured(ownerId).map(text));
    for (const key of await documentKeys) {
      await settleEditorStickyMutations(projectId, key);
      const current = await listEditorStickies(projectId, key);
      if (current.some((sticky) => !known.has(text(sticky)))) return true;
    }
    return false;
  }

  return { capture, rememberDeleted, captured, restore, changedSinceCapture };
}

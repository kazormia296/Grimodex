/**
 * 断片の詳細欄の題と本文の、保存できなかった下書きの戻し（問 90、DR-M4G-21〜27）。
 * 2 欄は 1 つの AutoSave が持つので、預ける口は欄ごとの未保存の印で分ける。
 */
import i18next from "i18next";
import { toast } from "sonner";
import { useDetachedDraft } from "@/hooks/detachedDrafts";
import {
  AlreadyNotifiedSaveError,
  type useAutoSave,
} from "@/hooks/useAutoSave";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  detailDraftKey,
  type DetailDraftSource,
} from "@/features/editor/document/documentKey";
import { canonicalStoredBody } from "@/features/editor/document/storedBodyCompare";
import { getSnippet } from "./api";

export type SnippetField = "title" | "content";

const FIELDS: readonly SnippetField[] = ["title", "content"];

type Texts = Partial<Record<SnippetField, string>>;

/** 欄の HTML と保存された平文・HTML・doc は、照合の時だけ同じ形にする。 */
function comparable(field: SnippetField, value: string): string {
  return field === "content" ? canonicalStoredBody(value) : value;
}

export interface SnippetDraftBase {
  /** 欄ごとの土台：読んだ値か、最後に保存した値。 */
  saved: Record<SnippetField, string>;
  /** 戻した下書きで、まだ書けていない欄。書く前に保存先を読む。 */
  restored: Set<SnippetField>;
  /** この表示で打った欄。打った欄には戻さない。 */
  edited: Set<SnippetField>;
  /** 部品が外れた。帯は出せない。 */
  retired: boolean;
  /** 保存先を読み直している数。読み直す間は下書きを移さない。 */
  reloading: number;
  load: (latest: Texts) => void;
  same: (field: SnippetField, value: string) => boolean;
  assertStillBased: (current: Texts) => Promise<void>;
}

export function createSnippetDraftBase(
  snippet: { id: string; projectId: string; title: string; content: string },
  documentKey: DetailDraftSource,
): SnippetDraftBase {
  const base: SnippetDraftBase = {
    saved: { title: snippet.title, content: snippet.content },
    restored: new Set(),
    edited: new Set(),
    retired: false,
    reloading: 0,
    load(latest) {
      for (const field of FIELDS) {
        const value = latest[field];
        if (value === undefined) continue;
        base.saved[field] = value;
        base.restored.delete(field);
      }
    },
    same(field, value) {
      return comparable(field, base.saved[field]) === comparable(field, value);
    },
    async assertStillBased(current) {
      const fields = FIELDS.filter(
        (field) => current[field] !== undefined && base.restored.has(field),
      );
      if (fields.length === 0) return;
      const latest = await getSnippet(snippet.projectId, snippet.id);
      const moved =
        !latest ||
        fields.some((field) => {
          const stored = comparable(field, latest[field]);
          return (
            stored !== comparable(field, base.saved[field]) &&
            stored !== comparable(field, current[field]!)
          );
        });
      if (!moved) return;
      const message = `snippet changed since the draft: ${snippet.id}`;
      if (base.retired) {
        // 帯は出せないので、版の衝突と同じ文で知らせる（内部の文は画面に出さない）。
        toast.error(i18next.t("snippets.store.editConflict"));
        throw new AlreadyNotifiedSaveError(message);
      }
      useExternalWriteStore.getState().pushConflict({
        documentKey: detailDraftKey(documentKey),
        sceneId: snippet.id,
        domain: "snippet",
        opType: "snippet.update",
        entityId: snippet.id,
      });
      throw new AlreadyNotifiedSaveError(message);
    },
  };
  return base;
}

/** 1 欄の下書きの預かりと戻し。`useAutoSave` より後に呼ぶ。 */
export function useSnippetFieldDraft(options: {
  snippetId: string;
  field: SnippetField;
  base: SnippetDraftBase;
  autoSave: ReturnType<typeof useAutoSave>;
  /** この欄が未保存か。落とすと AutoSave はこの欄を書かない。 */
  dirty: { current: boolean };
  /** どの欄にも未保存が無いか。 */
  idle: () => boolean;
  value: () => string;
  canRestore: () => boolean;
  /** 戻した値を欄に入れ、未保存の印を付ける。 */
  show: (value: string) => void;
}): void {
  const { field, base, autoSave, dirty, value, canRestore, show } = options;
  useDetachedDraft<string>(
    `snippet:${options.snippetId}:${field}`,
    {
      // 取り消した AutoSave の下書きは戻さないので、状態は AutoSave に合わせる。
      status: () => (dirty.current ? autoSave.status() : "clean"),
      flush: autoSave.flush,
      cancel: () => {
        dirty.current = false;
        // 何も持たない AutoSave を止まったまま残すと、終了や切替を塞ぐ。
        if (options.idle()) autoSave.cancel();
      },
    },
    {
      read: () => ({ value: value(), base: base.saved[field] }),
      canRestore: () => base.reloading === 0 && canRestore(),
      isEdited: () => base.edited.has(field),
      restore: (draft) => {
        base.saved[field] = draft.base;
        base.restored.add(field);
        show(draft.value);
        autoSave.schedule();
        void autoSave.flush().catch(() => {});
      },
    },
  );
}

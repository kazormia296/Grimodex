/**
 * Codex の詳細欄の要約・本文・メモの、保存できなかった下書きの戻し（問 90、
 * DR-M4G-21〜27）。3 欄は 1 つの部品に同居するので、土台と印は欄ごとに持つ。
 */
import i18next from "i18next";
import { toast } from "sonner";
import { summaryDraftFromStored } from "./summaryDraft";
import { useDetachedDraft } from "@/hooks/detachedDrafts";
import {
  AlreadyNotifiedSaveError,
  type useAutoSave,
} from "@/hooks/useAutoSave";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { readStoredBody } from "@/features/editor/document/readStoredBody";
import {
  detailDraftKey,
  type DetailDraftSource,
} from "@/features/editor/document/documentKey";
import { getCodexEntry } from "../api";

export type CodexTextField = "summary" | "content" | "notes";

const FIELDS: readonly CodexTextField[] = ["summary", "content", "notes"];

type Texts = Partial<Record<CodexTextField, string | null>>;

/** 送った概要は下書きのまま。本文とメモの `{}` は空。 */
function sentText(data: Texts, field: CodexTextField): string {
  const raw = data[field] ?? "";
  if (field === "summary") return raw;
  return raw === "{}" ? "" : raw;
}

function storedText(row: Texts, field: CodexTextField): string {
  return field === "summary"
    ? summaryDraftFromStored(row.summary)
    : sentText(row, field);
}

/**
 * メモの欄は doc の JSON を返す。保存が平文（CRLF を含む）や空でも、打って戻した欄を
 * 手元の変更に数えないように、比べる時だけ両方を欄が読む doc にそろえる。保存する文は
 * 変えない。
 */
function comparable(field: CodexTextField, text: string): string {
  if (field !== "notes") return text;
  return JSON.stringify(
    readStoredBody(text) || { type: "doc", content: [{ type: "paragraph" }] },
  );
}

export interface CodexDraftBase {
  /** 欄ごとの土台：読んだ値か、最後に保存した値。 */
  saved: Record<CodexTextField, string>;
  /** 戻した下書きで、まだ書けていない欄。書く前に保存先を読む。 */
  restored: Set<CodexTextField>;
  /** この表示で打った欄。打った欄には戻さない。 */
  edited: Set<CodexTextField>;
  /** 部品が外れた。帯は出せない。 */
  retired: boolean;
  /** 保存先を読み直している数。読み直す間は下書きを移さない。 */
  reloading: number;
  load: (latest: Texts, fields?: readonly CodexTextField[]) => void;
  wrote: (data: object) => void;
  same: (field: CodexTextField, value: string) => boolean;
  assertStillBased: (data: Texts) => Promise<void>;
}

export function createCodexDraftBase(
  entry: Texts & { id: string; projectId: string },
  documentKey: DetailDraftSource,
): CodexDraftBase {
  const base: CodexDraftBase = {
    saved: {
      summary: storedText(entry, "summary"),
      content: storedText(entry, "content"),
      notes: storedText(entry, "notes"),
    },
    restored: new Set(),
    edited: new Set(),
    retired: false,
    reloading: 0,
    load(latest, fields = FIELDS) {
      for (const field of fields) {
        base.saved[field] = storedText(latest, field);
        base.restored.delete(field);
      }
    },
    wrote(data) {
      const written = data as Texts;
      for (const field of FIELDS) {
        if (written[field] === undefined) continue;
        base.saved[field] = sentText(written, field);
        base.restored.delete(field);
      }
    },
    same(field, value) {
      return comparable(field, base.saved[field]) === comparable(field, value);
    },
    // 版は項目全体で進むので、欄の値で比べる（DR-M4G-23）。
    async assertStillBased(data) {
      const fields = FIELDS.filter(
        (field) => data[field] !== undefined && base.restored.has(field),
      );
      if (fields.length === 0) return;
      const latest = await getCodexEntry(entry.projectId, entry.id);
      const moved =
        !latest ||
        fields.some((field) => {
          const stored = comparable(field, storedText(latest, field));
          return (
            stored !== comparable(field, base.saved[field]) &&
            stored !== comparable(field, sentText(data, field))
          );
        });
      if (!moved) return;
      const message = `codex entry changed since the draft: ${entry.id}`;
      if (base.retired) {
        // 帯は出せないので、版の衝突と同じ文で知らせる（内部の文は画面に出さない）。
        toast.error(i18next.t("codex.store.editConflict"));
        throw new AlreadyNotifiedSaveError(message);
      }
      useExternalWriteStore.getState().pushConflict({
        documentKey: detailDraftKey(documentKey),
        sceneId: entry.id,
        domain: "codex",
        opType: "codex.update",
        entityId: entry.id,
      });
      throw new AlreadyNotifiedSaveError(message);
    },
  };
  return base;
}

/**
 * 1 欄の下書きの預かりと戻し。欄の `useAutoSave` より後に呼ぶ。
 */
export function useCodexFieldDraft(options: {
  entryId: string;
  field: CodexTextField;
  base: CodexDraftBase;
  autoSave: ReturnType<typeof useAutoSave>;
  value: { current: string };
  canRestore: () => boolean;
  /** 戻した値を表示に入れ、未保存の印を付ける。 */
  show: (value: string) => void;
}): void {
  const { entryId, field, base, autoSave, value, canRestore, show } = options;
  useDetachedDraft<string>(`codex:${entryId}:${field}`, autoSave, {
    read: () => ({ value: value.current, base: base.saved[field] }),
    canRestore: () => base.reloading === 0 && canRestore(),
    isEdited: () => base.edited.has(field),
    restore: (draft) => {
      value.current = draft.value;
      base.saved[field] = draft.base;
      base.restored.add(field);
      // 戻した下書きは手元の文。「保持」で書く側に数える。
      base.edited.add(field);
      show(draft.value);
      autoSave.schedule();
      void autoSave.flush().catch(() => {});
    },
  });
}

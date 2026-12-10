/**
 * Codex の詳細欄の要約・本文・メモの、保存できなかった下書きの戻し（問 90、
 * DR-M4G-21〜27）。3 欄は 1 つの部品に同居するので、土台と印は欄ごとに持つ。
 */
import i18next from "i18next";
import {
  summaryDocFromPlain,
  summaryPlain,
} from "@/../electron/shared/summaryDocument";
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
import { getCodexEntry } from "../api";
import { samePhaseSummary } from "./phaseSummaryDocument";

export type CodexTextField = "summary" | "content" | "notes";

const FIELDS: readonly CodexTextField[] = ["summary", "content", "notes"];

type Texts = Partial<Record<CodexTextField, string | null>>;
type SummaryDraftFormat = "plain" | "document";

/** 文字列は平文。文書は呼び手が形式を明示する。 */
export type CodexSummaryDraft =
  | string
  | Readonly<{ value: string; format: "document" }>;

/** 読み込み時と同じ形にする（本文とメモの `{}` は空）。 */
function textOf(source: Texts, field: CodexTextField): string {
  const raw = source[field] ?? "";
  return field !== "summary" && raw === "{}" ? "" : raw;
}

type DraftText = CodexSummaryDraft | { plain: string; stored: string | null };

export interface CodexDraftBase {
  /** 表示・未保存判定の土台。概要は平文。 */
  saved: Record<CodexTextField, string>;
  /** 照合用の概要の保存値。null は書込み版の値を確認できなかった場合だけ。 */
  storedSummary: string | null;
  /** 戻した下書きで、まだ書けていない欄。書く前に保存先を読む。 */
  restored: Set<CodexTextField>;
  /** この表示で打った欄。打った欄には戻さない。 */
  edited: Set<CodexTextField>;
  /** 部品が外れた。帯は出せない。 */
  retired: boolean;
  /** 保存先を読み直している数。読み直す間は下書きを移さない。 */
  reloading: number;
  hasChanged: (field: CodexTextField, draft: CodexSummaryDraft) => boolean;
  load: (latest: Texts, fields?: readonly CodexTextField[]) => void;
  wrote: (
    data: object,
    writtenRow?: { summary: string | null },
    summaryFormat?: SummaryDraftFormat,
  ) => void;
  assertStillBased: (
    data: Texts,
    summaryFormat?: SummaryDraftFormat,
  ) => Promise<void>;
}

export function createCodexDraftBase(
  entry: Texts & { id: string; projectId: string },
  documentKey: DetailDraftSource,
): CodexDraftBase {
  const base: CodexDraftBase = {
    saved: {
      summary: summaryPlain(textOf(entry, "summary")),
      content: textOf(entry, "content"),
      notes: textOf(entry, "notes"),
    },
    storedSummary: textOf(entry, "summary"),
    restored: new Set(),
    edited: new Set(),
    retired: false,
    reloading: 0,
    hasChanged(field, draft) {
      return typeof draft === "string"
        ? draft !== base.saved[field]
        : !samePhaseSummary(draft.value, base.storedSummary);
    },
    load(latest, fields = FIELDS) {
      for (const field of fields) {
        const stored = textOf(latest, field);
        if (field === "summary") base.storedSummary = stored;
        base.saved[field] = field === "summary" ? summaryPlain(stored) : stored;
        base.restored.delete(field);
      }
    },
    wrote(data, writtenRow, summaryFormat = "plain") {
      const written = data as Texts;
      for (const field of FIELDS) {
        if (written[field] === undefined) continue;
        if (field === "summary") {
          // 平文を送っても Native が現在の出典付き保存値を維持することがある。
          base.storedSummary = writtenRow ? textOf(writtenRow, field) : null;
        }
        const value = textOf(written, field);
        base.saved[field] =
          field === "summary" && summaryFormat === "document"
            ? summaryPlain(value)
            : value;
        base.restored.delete(field);
      }
    },
    // 版は項目全体で進むので、欄の値で比べる（DR-M4G-23）。
    async assertStillBased(data, summaryFormat = "plain") {
      const fields = FIELDS.filter(
        (field) => data[field] !== undefined && base.restored.has(field),
      );
      if (fields.length === 0) return;
      const latest = await getCodexEntry(entry.projectId, entry.id);
      const moved =
        !latest ||
        fields.some((field) => {
          const stored = textOf(latest, field);
          const draft = textOf(data, field);
          if (field === "summary") {
            return (
              !samePhaseSummary(stored, base.storedSummary) &&
              !samePhaseSummary(
                stored,
                summaryFormat === "document"
                  ? draft
                  : summaryDocFromPlain(draft),
              )
            );
          }
          return stored !== base.saved[field] && stored !== draft;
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
export function useCodexFieldDraft(
  options: {
    entryId: string;
    base: CodexDraftBase;
    autoSave: ReturnType<typeof useAutoSave>;
    canRestore: () => boolean;
    /** 戻した値を表示に入れ、未保存の印を付ける。概要は常に平文で表示する。 */
    show: (value: string) => void;
  } & (
    | { field: "summary"; value: { current: CodexSummaryDraft } }
    | { field: "content" | "notes"; value: { current: string } }
  ),
): void {
  const { entryId, field, base, autoSave, value, canRestore, show } = options;
  useDetachedDraft<DraftText>(`codex:${entryId}:${field}`, autoSave, {
    read: () => ({
      value: value.current,
      base:
        field === "summary"
          ? { plain: base.saved.summary, stored: base.storedSummary }
          : base.saved[field],
    }),
    canRestore: () => base.reloading === 0 && canRestore(),
    isEdited: () => base.edited.has(field),
    restore: (draft) => {
      const text = draft.value;
      if (
        typeof text !== "string" &&
        !("format" in text && text.format === "document")
      ) {
        return;
      }
      if (options.field === "summary") options.value.current = text;
      else if (typeof text === "string") options.value.current = text;
      else return;
      if (typeof draft.base === "string") {
        base.saved[field] = draft.base;
      } else if (field === "summary" && "stored" in draft.base) {
        base.saved.summary = draft.base.plain;
        base.storedSummary = draft.base.stored;
      }
      base.restored.add(field);
      // 戻した下書きは手元の文。「保持」で書く側に数える。
      base.edited.add(field);
      show(typeof text === "string" ? text : summaryPlain(text.value));
      autoSave.schedule();
      void autoSave.flush().catch(() => {});
    },
  });
}

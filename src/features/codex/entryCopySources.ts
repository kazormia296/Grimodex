import type { CodexEntry } from "./api";
import {
  latestDetachedDraft,
  savingDetachedDrafts,
} from "@/hooks/detachedDrafts";
import {
  summaryDisplay,
  summaryLF,
} from "@/../electron/shared/summaryDocument";
import { hasExternalEditConflictForId } from "@/lib/externalEditConflictRegistry";
import { summaryDraftFromStored } from "./components/summaryDraft";

/** 画面にあって、保存できたと言えない、複製が写す欄の値。概要は平文。 */
export type UnsentCopyFields = Partial<
  Pick<
    CodexEntry,
    | "type"
    | "name"
    | "summary"
    | "aliases"
    | "excludedAliases"
    | "childrenBudget"
  >
>;
export interface EntryCopySource {
  /** 今の値（同期）。 */
  read(): UnsentCopyFields;
  /** 詳細欄だけ：概要の下書きを保存する。 */
  flush?(): Promise<void>;
  /** 詳細欄だけ：この表示で概要を打った。 */
  summaryEdited?(): boolean;
  /** 詳細欄だけ：概要が、開き直して受け取った（保存先と照合する）下書き。 */
  restoredDraft?(): boolean;
}
const sources = new Map<string, Set<EntryCopySource>>();
export function registerEntryCopySource(
  entryId: string,
  source: EntryCopySource,
): () => void {
  const registered = sources.get(entryId) ?? new Set<EntryCopySource>();
  registered.add(source);
  sources.set(entryId, registered);
  return () => {
    registered.delete(source);
    if (!registered.size) sources.delete(entryId);
  };
}
export function sameCopyValue(
  key: keyof UnsentCopyFields,
  value: string,
  row: CodexEntry,
): boolean {
  if (key === "name") return value.trim() === row.name.trim();
  if (key === "summary")
    return summaryLF(value) === summaryDisplay(row.summary ?? undefined);
  if (key === "aliases" || key === "excludedAliases")
    return value === (row[key] ?? "[]");
  if (key === "childrenBudget")
    return value === (row.childrenBudget ?? "compact");
  return value === row.type;
}
/**
 * 複製を押した時点の値を持ち、待った後の行と比べる。断るのは、押した時の値も
 * 今の値も行と違う欄がある時だけ。押した後の入力は、写しに入らないだけ。
 */
export function captureEntryCopy(entryId: string) {
  const list = [...(sources.get(entryId) ?? [])];
  const key = `codex:${entryId}:summary`;
  const editedAtPress = list.some((s) => s.summaryEdited?.());
  // 概要は、出ている欄の値。無ければ、押した時に欄が未編集なら預かりの最新。
  const summary = (): string | undefined => {
    for (const s of list) {
      const value = s.read().summary;
      if (value != null) return value;
    }
    return editedAtPress
      ? undefined
      : (() => {
          const held = latestDetachedDraft<string>(key);
          return held ? summaryDisplay(held.read().value) : undefined;
        })();
  };
  // ほかの欄は登録ごとに比べる（同じ欄の値が 2 か所から来る）。
  const fields = () =>
    list.map((s) => {
      const { summary: _, ...rest } = s.read();
      return rest;
    });
  const atPress = { fields: fields(), summary: summary() };
  return {
    async flush(readRow: () => Promise<CodexEntry | undefined>): Promise<void> {
      for (const held of savingDetachedDrafts(key))
        await held.flush().catch(() => {});
      const flushers = list.filter((s) => s.flush);
      for (const source of flushers) await source.flush!().catch(() => {});
      if (flushers.length) return;
      const held = latestDetachedDraft<string>(key);
      if (!held) return;
      const row = await readRow();
      if (row && summaryDraftFromStored(row.summary) !== held.read().base)
        return;
      await held.flush().catch(() => {});
    },
    differs(row: CodexEntry): boolean {
      const now = fields();
      for (let i = 0; i < atPress.fields.length; i++) {
        for (const [rawKey, before] of Object.entries(atPress.fields[i])) {
          const field = rawKey as keyof UnsentCopyFields;
          const current = (
            now[i] as Record<string, string | undefined> | undefined
          )?.[rawKey];
          if (
            before !== undefined &&
            !sameCopyValue(field, String(before), row) &&
            current !== undefined &&
            !sameCopyValue(field, String(current), row)
          )
            return true;
        }
      }
      const currentSummary = summary();
      return (
        atPress.summary !== undefined &&
        currentSummary !== undefined &&
        !sameCopyValue("summary", atPress.summary, row) &&
        !sameCopyValue("summary", currentSummary, row)
      );
    },
    reason(): "editConflict" | "updateFailed" {
      return hasExternalEditConflictForId(entryId) &&
        !list.some((s) => s.restoredDraft?.())
        ? "editConflict"
        : "updateFailed";
    },
  };
}
/**
 * 保存待ちの patch から、DB の行と同じになった欄を除く。何も除かなければ同じ
 * object を返す。
 */
export function withoutMatchedKeys<T extends object>(
  pending: T,
  row: CodexEntry,
  screen: { name: string; readingsMatch: boolean },
): T {
  const next = { ...pending } as Record<string, unknown>;
  for (const key of [
    "type",
    "aliases",
    "excludedAliases",
    "childrenBudget",
  ] as const) {
    const value = (pending as Record<string, unknown>)[key];
    if (value !== undefined && sameCopyValue(key, String(value), row))
      delete next[key];
  }
  if (
    (pending as Record<string, unknown>).name !== undefined &&
    sameCopyValue("name", screen.name, row)
  ) {
    delete next.name;
    if (screen.readingsMatch) delete next.readings;
  }
  return Object.keys(next).length === Object.keys(pending).length
    ? pending
    : (next as T);
}

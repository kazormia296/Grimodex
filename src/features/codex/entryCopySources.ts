import type { CodexEntry } from "./api";
import { settleDetachedDrafts } from "@/hooks/detachedDrafts";

/** 画面にあって、保存できたと言えない、複製が写す欄の値。 */
export type UnsentCopyFields = Partial<
  Pick<
    CodexEntry,
    "type" | "name" | "aliases" | "excludedAliases" | "childrenBudget"
  >
>;
export type SettleCopySource = () => Promise<UnsentCopyFields>;

const sources = new Map<string, Set<SettleCopySource>>();

export function registerEntryCopySource(
  entryId: string,
  settle: SettleCopySource,
): () => void {
  const registered = sources.get(entryId) ?? new Set<SettleCopySource>();
  registered.add(settle);
  sources.set(entryId, registered);
  return () => {
    registered.delete(settle);
    if (registered.size === 0) sources.delete(entryId);
  };
}

export async function settleEntryCopySources(
  entryId: string,
): Promise<UnsentCopyFields[]> {
  const unsent: UnsentCopyFields[] = [];
  for (const settle of [...(sources.get(entryId) ?? [])]) {
    unsent.push(await settle());
  }
  await settleDetachedDrafts(`codex:${entryId}:summary`);
  return unsent;
}

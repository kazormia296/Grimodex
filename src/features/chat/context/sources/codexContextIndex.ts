import type {
  CodexContextEntry,
  CodexContextMetadataEntry,
} from "@/features/codex/api";

import { isCodexContextModeHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";

type VisibilityRow = Pick<CodexContextEntry, "id" | "contextMode">;
export type CheckCodexVisibility = (
  index: ReadonlyMap<string, VisibilityRow>,
  bodies: readonly VisibilityRow[],
) => void;

export async function retryCodexVisibilityConflict<T>(
  collect: (check: CheckCodexVisibility) => Promise<T>,
): Promise<T> {
  const observed = new Set<string>();
  const conflict = new Error(
    "codex visibility changed during context collection",
  );
  const check: CheckCodexVisibility = (index, bodies) => {
    // 索引だけの名前も使われるため、再公開された索引は公開根拠にしない。
    for (const id of observed) {
      const row = index.get(id);
      if (row && !isCodexContextModeHiddenFromAi(row.contextMode))
        throw conflict;
    }
    let changed = false;
    for (const body of bodies) {
      const row = index.get(body.id);
      if (isCodexContextModeHiddenFromAi(body.contextMode)) {
        if (row && !isCodexContextModeHiddenFromAi(row.contextMode)) {
          observed.add(body.id);
          changed = true;
        }
      } else if (observed.has(body.id)) throw conflict;
    }
    if (changed) throw conflict;
  };
  try {
    return await collect(check);
  } catch (error) {
    if (error !== conflict) throw error;
    return collect(check);
  }
}

const EMPTY_CODEX_CONTENT = "{}";

export type CodexContextIndexEntry = CodexContextMetadataEntry &
  Pick<CodexContextEntry, "content">;

export type CodexNameLookupEntry = Pick<CodexContextEntry, "id" | "name">;

export function stripCodexContent(
  entry: CodexContextEntry,
): CodexContextMetadataEntry {
  const { content: _content, ...metadata } = entry;
  return metadata;
}

export function toCodexContextIndexEntry(
  entry: CodexContextMetadataEntry,
): CodexContextIndexEntry {
  return { ...entry, content: EMPTY_CODEX_CONTENT };
}

export function toCodexContextIndexEntries(
  entries: readonly CodexContextMetadataEntry[],
): CodexContextIndexEntry[] {
  return entries.map(toCodexContextIndexEntry);
}

export function uniqueIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)];
}

export function entriesById<T extends { id: string }>(
  entries: readonly T[],
): Map<string, T> {
  return new Map(entries.map((entry) => [entry.id, entry] as const));
}

export function orderEntriesByIds<T extends { id: string }>(
  ids: Iterable<string>,
  entries: readonly T[],
): T[] {
  const byId = entriesById(entries);
  return uniqueIds(ids).flatMap((id) => {
    const entry = byId.get(id);
    return entry ? [entry] : [];
  });
}

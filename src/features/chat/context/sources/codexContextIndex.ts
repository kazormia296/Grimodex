import type {
  CodexContextEntry,
  CodexContextMetadataEntry,
} from "@/features/codex/api";

import { canIncludeResolvedCodexContext } from "@/features/codex/context/codexVisibilityPolicy";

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

/** The index selects candidates; only the reread row can authorize their content. */
export function rereadAutoCandidates(
  candidates: readonly CodexContextIndexEntry[],
  fullById: ReadonlyMap<string, CodexContextEntry>,
  reason: "current-mention" | "always",
): CodexContextEntry[] {
  return candidates.flatMap(({ id }) => {
    const full = fullById.get(id);
    return full && canIncludeResolvedCodexContext(full.contextMode, reason)
      ? [full]
      : [];
  });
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

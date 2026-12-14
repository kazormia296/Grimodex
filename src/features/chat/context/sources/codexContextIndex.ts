import type {
  CodexContextEntry,
  CodexContextMetadataEntry,
} from "@/features/codex/api";
import { isCodexContextModeHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";
import { CodexContextReadError } from "../codexContextReadError";

export { CodexContextReadError };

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

export async function rereadCodexContext<T>(
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch {
    throw new CodexContextReadError();
  }
}

type ResolvedModes = ReadonlyMap<
  string,
  { contextMode: string; appliedPhaseIds: readonly string[] }
>;

export function recordCodexContextModes(
  entries: readonly CodexContextEntry[],
  resolved: ResolvedModes,
  reads = new Map<string, Set<string>>(),
) {
  for (const entry of entries) {
    const state = resolved.get(entry.id);
    if (isCodexContextModeHiddenFromAi((state ?? entry).contextMode)) continue;
    const applied = reads.get(entry.id) ?? new Set<string>();
    for (const id of state?.appliedPhaseIds ?? []) applied.add(id);
    reads.set(entry.id, applied);
  }
  return reads;
}

export function recheckCodexContextModes(
  projectId: string,
  reads: ReadonlyMap<string, ReadonlySet<string>>,
  read: () => Promise<CodexContextMetadataEntry[]>,
  resolve: (entries: CodexContextIndexEntry[]) => Promise<ResolvedModes>,
): Promise<void> {
  return rereadCodexContext(async () => {
    const entries = toCodexContextIndexEntries(await read());
    if (entries.some((entry) => entry.projectId !== projectId)) {
      throw new CodexContextReadError();
    }
    const resolved = await resolve(entries);
    for (const entry of entries) {
      const expected = reads.get(entry.id);
      if (!expected) continue;
      const state = resolved.get(entry.id);
      if (isCodexContextModeHiddenFromAi((state ?? entry).contextMode)) {
        throw new CodexContextReadError();
      }
      if (!expected.size) continue;
      const applied = new Set(state?.appliedPhaseIds);
      for (const id of expected) {
        if (!applied.has(id)) throw new CodexContextReadError();
      }
    }
  });
}

export function assertCodexContextModes(
  indexById: ReadonlyMap<string, CodexContextIndexEntry>,
  entries: readonly CodexContextEntry[],
): void {
  for (const entry of entries) {
    const indexed = indexById.get(entry.id);
    if (
      indexed &&
      !isCodexContextModeHiddenFromAi(indexed.contextMode) &&
      isCodexContextModeHiddenFromAi(entry.contextMode)
    ) {
      throw new CodexContextReadError();
    }
  }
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

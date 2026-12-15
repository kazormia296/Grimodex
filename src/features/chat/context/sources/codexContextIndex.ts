import type {
  CodexContextEntry,
  CodexContextMetadataEntry,
  listCodexContextSnapshot,
} from "@/features/codex/api";
import type {
  CodexEntryPhase,
  CodexPhaseDetailOverride,
} from "@/features/codex/phaseApi";
import type {
  SceneTimeIndex,
  TemporalAnchor,
} from "@/features/codex/phaseResolver";
import { resolveCodexContextsForAi } from "@/features/codex/context/resolveCodexContextsForAi";
import {
  closeResolvedCodexForUnresolvableScene,
  listEntryIdsClosedForAi,
} from "@/../electron/shared/readDomain/features/codex/context/codexAiVisibility";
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

interface TemporalResolution {
  sceneTimeIndex: SceneTimeIndex;
  resolutionMode: unknown;
}

type RawDetail = {
  entryId: string;
  definitionId: string;
  value: string | null;
};

export interface CodexContextReadDeps {
  listCodexContextMetadata: (
    projectId: string,
  ) => Promise<CodexContextMetadataEntry[]>;
  listCodexContextSnapshot: typeof listCodexContextSnapshot;
  getTemporalResolution: (projectId: string) => TemporalResolution;
  listPhases: (entryIds: string[]) => Promise<CodexEntryPhase[]>;
  listPhaseDetailOverrides: (
    phaseIds: string[],
  ) => Promise<CodexPhaseDetailOverride[]>;
  listRawDetailValues: (entryIds: string[]) => Promise<RawDetail[]>;
}

export async function defaultCodexContextSnapshot(
  projectId: string,
  deps: CodexContextReadDeps,
) {
  const entries = await deps.listCodexContextMetadata(projectId);
  const phases = entries.length
    ? await deps.listPhases(entries.map((entry) => entry.id))
    : [];
  return { entries, phases };
}

export function resolveCodexContextRows(
  entries: CodexContextEntry[],
  phases: CodexEntryPhase[],
  anchor: TemporalAnchor,
  { sceneTimeIndex, resolutionMode }: TemporalResolution,
  phaseDetailOverrides: CodexPhaseDetailOverride[] = [],
  rawDetails: RawDetail[] = [],
) {
  const baseDetailsByEntry = new Map<string, Map<string, string | null>>();
  for (const detail of rawDetails) {
    const values =
      baseDetailsByEntry.get(detail.entryId) ??
      new Map<string, string | null>();
    values.set(detail.definitionId, detail.value);
    baseDetailsByEntry.set(detail.entryId, values);
  }
  const { resolvedById, phasesByEntry } = resolveCodexContextsForAi({
    entries,
    phases,
    phaseDetailOverrides,
    baseDetailsByEntry,
    anchor,
    sceneTimeIndex,
    resolutionMode,
  });
  const closedIds = listEntryIdsClosedForAi({
    anchor,
    sceneTimeIndex,
    phasesByEntry,
  });
  return {
    resolvedById: closeResolvedCodexForUnresolvableScene(
      resolvedById,
      closedIds,
    ),
    phasesByEntry,
  };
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
  anchor: TemporalAnchor,
  deps: CodexContextReadDeps,
): Promise<void> {
  return rereadCodexContext(async () => {
    const { entries, phases } = await deps.listCodexContextSnapshot(projectId);
    if (entries.some((entry) => entry.projectId !== projectId)) {
      throw new CodexContextReadError();
    }
    const { resolvedById: resolved } = resolveCodexContextRows(
      toCodexContextIndexEntries(entries),
      phases,
      anchor,
      deps.getTemporalResolution(projectId),
    );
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

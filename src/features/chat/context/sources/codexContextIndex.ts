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
import type { TurnContextRequest } from "../turnContextRequest";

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

type VisibilityEntry = Pick<
  CodexContextEntry,
  "id" | "summary" | "content" | "contextMode"
>;

export function resolveCodexContextRows(
  entries: VisibilityEntry[],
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

type VisibilitySnapshot = TemporalResolution & {
  entries: VisibilityEntry[];
  phases: CodexEntryPhase[];
};

// 送信時も準備と同じ起点と、実際に文脈に使った段階を照合する。
export const chatCodexChecks = new WeakMap<
  TurnContextRequest,
  {
    explicitCodexIds: ReadonlySet<string>;
    checkChatCodex: (snapshot: VisibilitySnapshot) => {
      excluded: Set<string>;
      manualOnly: Set<string>;
    };
  }
>();

export function recheckCodexContextModes(
  request: TurnContextRequest,
  reads: ReadonlyMap<string, ReadonlySet<string>>,
  anchor: TemporalAnchor,
  deps: CodexContextReadDeps,
  explicitIds: ReadonlySet<string>,
  bodyIds?: ReadonlySet<string>,
): Promise<void> {
  const { projectId } = request;
  const bodyReads = new Map<string, ReadonlySet<string>>();
  for (const id of bodyIds ?? []) bodyReads.set(id, new Set());
  // 項目の会話では、最新の段階を本文の起点に要求しない。
  const sceneId =
    "activeSceneId" in request ? request.activeSceneId.trim() : "";
  const bodyAnchor: TemporalAnchor = sceneId
    ? { kind: "scene", sceneId }
    : { kind: "base" };
  const check = (
    snapshot: VisibilitySnapshot,
    at: TemporalAnchor,
    expectedModes: ReadonlyMap<string, ReadonlySet<string>>,
  ) => {
    const { entries, phases } = snapshot;
    const { resolvedById } = resolveCodexContextRows(
      entries,
      phases,
      at,
      snapshot,
    );
    const excluded = new Set<string>();
    const manualOnly = new Set<string>();
    for (const entry of entries) {
      const expected = expectedModes.get(entry.id);
      if (!expected) continue;
      const state = resolvedById.get(entry.id);
      const mode = (state ?? entry).contextMode;
      if (isCodexContextModeHiddenFromAi(mode)) excluded.add(entry.id);
      if (mode === "suppress") manualOnly.add(entry.id);
      if (!expected.size) continue;
      const applied = new Set(state?.appliedPhaseIds);
      for (const id of expected) {
        if (!applied.has(id)) excluded.add(entry.id);
      }
    }
    return { excluded, manualOnly };
  };
  const checkAll = (snapshot: VisibilitySnapshot) => {
    const result = check(snapshot, anchor, reads);
    if (bodyReads.size) {
      const body = check(snapshot, bodyAnchor, bodyReads);
      for (const id of body.excluded) result.excluded.add(id);
    }
    return result;
  };
  return rereadCodexContext(async () => {
    const { entries, phases } = await deps.listCodexContextSnapshot(projectId);
    if (entries.some((entry) => entry.projectId !== projectId)) {
      throw new CodexContextReadError();
    }
    const prepared = checkAll({
      entries: toCodexContextIndexEntries(entries),
      phases,
      ...deps.getTemporalResolution(projectId),
    });
    if (prepared.excluded.size) throw new CodexContextReadError();
    if (request.purpose === "send") {
      chatCodexChecks.set(request, {
        explicitCodexIds: explicitIds,
        checkChatCodex(snapshot) {
          if (
            snapshot.entries.some(
              ({ id }) => !reads.has(id) && !bodyReads.has(id),
            )
          )
            throw new CodexContextReadError();
          const { excluded, manualOnly } = checkAll(snapshot);
          for (const id of manualOnly)
            if (prepared.manualOnly.has(id) || explicitIds.has(id))
              manualOnly.delete(id);
          return { excluded, manualOnly };
        },
      });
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

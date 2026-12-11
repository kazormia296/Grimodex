import type {
  CodexContextEntry,
  CodexContextMetadataEntry,
} from "@/features/codex/api";

import { isCodexContextModeHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";

import type {
  BuildSystemPromptInput,
  SystemPromptResult,
} from "../../contextBuilder";

type VisibilityRow = Pick<CodexContextEntry, "id" | "contextMode">;
export type CheckCodexVisibility = (
  index: ReadonlyMap<string, VisibilityRow>,
  bodies: readonly VisibilityRow[],
) => void;

type Destination = `codex:${string}` | "map" | "L3" | "FOCUS" | "CHRONICLE";
export interface RetrySelection {
  validate?: (
    result: Pick<SystemPromptResult, "contextPlan" | "layers">,
  ) => void;
}
export interface RetryCodexUse {
  observed: ReadonlySet<string>;
  used(id: string, destination?: Destination): void;
  conflict(destination: Destination): void;
}

export async function retryCodexVisibilityConflict<
  T extends { promptInput: BuildSystemPromptInput },
>(
  collect: (check: CheckCodexVisibility, retry?: RetryCodexUse) => Promise<T>,
  selection?: RetrySelection,
): Promise<T> {
  const observed = new Set<string>();
  const conflict = new Error(
    "codex visibility changed during context collection",
  );
  const check: CheckCodexVisibility = (index, bodies) => {
    let changed = false;
    for (const body of bodies) {
      const row = index.get(body.id);
      if (
        row &&
        !isCodexContextModeHiddenFromAi(row.contextMode) &&
        isCodexContextModeHiddenFromAi(body.contextMode)
      ) {
        observed.add(body.id);
        changed = true;
      }
    }
    if (changed) throw conflict;
  };
  try {
    return await collect(check);
  } catch (error) {
    if (error !== conflict) throw error;
    // 任意ソースの catch に握りつぶされないよう、採用先を記録して出口で照合する。
    const destinations = new Set<string>();
    const retry: RetryCodexUse = {
      observed,
      used: (id, destination = `codex:${id}`) => {
        if (observed.has(id)) destinations.add(destination);
      },
      conflict: (destination) => destinations.add(destination),
    };
    const result = await collect(check, retry);
    const input = result.promptInput;
    for (const entry of input.codexEntries ?? []) retry.used(entry.id);
    for (const pin of input.pinnedCodexEntries ?? []) {
      retry.used(pin.id);
      for (const child of pin.children ?? []) retry.used(child.id);
    }
    for (const entry of input.relationCodexEntries ?? []) retry.used(entry.id);
    for (const edge of input.intraContextRelations ?? []) {
      retry.used(edge.fromId, `codex:${edge.toId}`);
      retry.used(edge.toId, `codex:${edge.fromId}`);
    }
    if (input.focusSubject?.kind === "codex")
      retry.used(input.focusSubject.entry.id, "FOCUS");
    for (const link of input.scene.semanticLinks ?? []) {
      if (link.text.trim() && link.entryName.trim())
        retry.used(link.entryId, "L3");
    }
    if (destinations.size) {
      if (!selection) throw conflict;
      selection.validate = ({ contextPlan, layers }) => {
        if (
          contextPlan?.items.some(({ key, kind }) =>
            destinations.has(kind === "map" ? "map" : key),
          ) ||
          layers.some(({ layer, used }) => used > 0 && destinations.has(layer))
        )
          throw conflict;
      };
    }
    return result;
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

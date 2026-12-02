import {
  resolveCodexContexts as resolveKnownCodexContexts,
  type ResolvableCodexContextEntry,
  type ResolveCodexContextsInput,
  type ResolvedCodexContexts,
} from "@/../electron/shared/readDomain/features/codex/context/resolvedCodexContext";
import { resolveAiPhaseMode } from "./aiPhaseResolution";

export * from "@/../electron/shared/readDomain/features/codex/context/resolvedCodexContext";

export function resolveCodexContexts<
  TEntry extends ResolvableCodexContextEntry,
>(
  input: Omit<ResolveCodexContextsInput<TEntry>, "resolutionMode"> & {
    resolutionMode: unknown;
  },
): ResolvedCodexContexts<TEntry> {
  const resolution = resolveAiPhaseMode(input.resolutionMode);
  if (resolution.kind === "resolved") {
    return resolveKnownCodexContexts({
      ...input,
      resolutionMode: resolution.mode,
    });
  }
  // Callers use Base when a resolved row is absent, so close every candidate explicitly.
  return {
    entriesById: new Map(input.entries.map((entry) => [entry.id, entry])),
    phasesByEntry: new Map(),
    resolvedById: new Map(
      input.entries.map((entry) => [
        entry.id,
        {
          contextMode: "hidden",
          summary: null,
          content: "",
          detailValues: new Map(),
          appliedPhaseIds: [],
          activePhaseId: null,
          activePhaseLabel: null,
          axisUsed: null,
          fallbackReason: null,
        },
      ]),
    ),
  };
}

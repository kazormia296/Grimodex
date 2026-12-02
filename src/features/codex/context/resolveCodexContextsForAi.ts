/**
 * AI 向けの Codex 文脈の解決。解決モードを検証し、不明なら全項目を閉じる（Mastra Main の `resolveReadInputMode` と同じ判定）。
 * `resolvedCodexContext.ts` は 1 行の再 export に保つ（`readDomainReExportPure.test.ts` が固定する）ので、検証付きの入口はここに置く。
 */
import {
  resolveCodexContexts as resolveKnownCodexContexts,
  type ResolvableCodexContextEntry,
  type ResolveCodexContextsInput,
  type ResolvedCodexContexts,
} from "@/../electron/shared/readDomain/features/codex/context/resolvedCodexContext";
import { resolveAiPhaseMode } from "./aiPhaseResolution";

export function resolveCodexContextsForAi<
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

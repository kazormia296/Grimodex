import { summaryPlainOrNull } from "../../../../summaryDocument.js";
import {
  summaryForAi,
  unreadableSummaryMark,
} from "../../../../summaryReadSafety.js";
import type {
  CodexEntryPhase,
  CodexPhaseDetailOverride,
} from "../../../db/schema.js";
import {
  resolveCodexState,
  type PhaseResolutionMode,
  type ResolvedCodexState,
  type SceneTimeIndex,
  type TemporalAnchor,
} from "../phaseResolver.js";
export {
  canExposeResolvedCodexIdentity,
  canIncludeResolvedCodexContext,
  type CodexContextInclusionReason,
  type CodexContextExposure,
  resolveCodexContextExposure,
} from "./codexVisibilityPolicy.js";

export type ResolvableCodexContextEntry = {
  id: string;
  summary: string | null;
  content: string;
  contextMode: string;
};

export interface ResolveCodexContextsInput<
  TEntry extends ResolvableCodexContextEntry,
> {
  entries: readonly TEntry[];
  phases: readonly CodexEntryPhase[];
  phaseDetailOverrides?: readonly CodexPhaseDetailOverride[];
  baseDetailsByEntry?: ReadonlyMap<string, ReadonlyMap<string, string | null>>;
  anchor: TemporalAnchor;
  sceneTimeIndex: SceneTimeIndex;
  resolutionMode: PhaseResolutionMode;
}

export interface ResolvedCodexContexts<TEntry> {
  resolvedById: Map<string, ResolvedCodexState>;
  phasesByEntry: Map<string, CodexEntryPhase[]>;
  entriesById: Map<string, TEntry>;
}

/**
 * Resolve every AI candidate at one temporal anchor before any visibility or
 * trigger policy is applied. Keeping the batch boundary here prevents callers
 * from accidentally selecting against Base rows and resolving only afterward.
 */
export function resolveCodexContexts<
  TEntry extends ResolvableCodexContextEntry,
>(input: ResolveCodexContextsInput<TEntry>): ResolvedCodexContexts<TEntry> {
  const phasesByEntry = new Map<string, CodexEntryPhase[]>();
  for (const phase of input.phases) {
    const phases = phasesByEntry.get(phase.entryId) ?? [];
    phases.push(phase);
    phasesByEntry.set(phase.entryId, phases);
  }

  const overridesByPhase = new Map<string, CodexPhaseDetailOverride[]>();
  for (const override of input.phaseDetailOverrides ?? []) {
    const overrides = overridesByPhase.get(override.phaseId) ?? [];
    overrides.push(override);
    overridesByPhase.set(override.phaseId, overrides);
  }

  const entriesById = new Map(input.entries.map((entry) => [entry.id, entry]));
  const resolvedById = new Map<string, ResolvedCodexState>();
  for (const entry of input.entries) {
    const phases = phasesByEntry.get(entry.id) ?? [];
    const phaseDetails = new Map<string, CodexPhaseDetailOverride[]>();
    for (const phase of phases) {
      phaseDetails.set(phase.id, overridesByPhase.get(phase.id) ?? []);
    }
    resolvedById.set(
      entry.id,
      resolveCodexState(
        entry,
        phases,
        phaseDetails,
        new Map(input.baseDetailsByEntry?.get(entry.id) ?? []),
        input.anchor,
        input.sceneTimeIndex,
        input.resolutionMode,
        { foldForAi: true },
      ),
    );
  }

  return { resolvedById, phasesByEntry, entriesById };
}

type ResolvedSummary = Pick<
  ResolvedCodexState,
  "summary" | "summaryUnreadable"
>;

export function contextSummary(
  entry: Pick<ResolvableCodexContextEntry, "summary">,
  resolved?: ResolvedSummary,
): { summary: string; summaryUnreadable?: true } {
  // 文脈バーは従来の平文を表示し、プロンプト側だけ印を使う。
  if (resolved)
    return {
      summary: resolved.summary ?? "",
      ...(resolved.summaryUnreadable && { summaryUnreadable: true }),
    };
  const { text, unreadable } = summaryForAi(entry.summary);
  return unreadable
    ? {
        summary: summaryPlainOrNull(entry.summary) ?? "",
        summaryUnreadable: true,
      }
    : { summary: text ?? "" };
}

export function contextSummaryForAi(
  entry: Pick<ResolvableCodexContextEntry, "summary">,
  resolved: ResolvedSummary | undefined,
  lang?: string | null,
  body = "",
): { content: string; summaryUnreadable?: true } {
  if (body) return { content: body };
  const value = contextSummary(entry, resolved);
  return value.summaryUnreadable
    ? { content: unreadableSummaryMark(lang), summaryUnreadable: true }
    : { content: value.summary };
}

export function materializeResolvedCodexContext<
  TEntry extends ResolvableCodexContextEntry,
>(
  entry: TEntry,
  resolved: ResolvedCodexState,
  phases: readonly CodexEntryPhase[] | undefined,
): TEntry {
  // Row consumers (including the context bar) expect a stored summary, not resolved text.
  let summary = entry.summary;
  if (phases && resolved.appliedPhaseIds.length) {
    const overrides = new Map(phases.map((p) => [p.id, p.summaryOverride]));
    for (const id of resolved.appliedPhaseIds)
      summary = overrides.get(id) ?? summary;
  }
  return {
    ...entry,
    summary: resolved.summary === null ? null : summary,
    content: resolved.content,
    contextMode: resolved.contextMode,
  };
}

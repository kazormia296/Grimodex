import { unreadableSummaryMark } from "@/../electron/shared/summaryReadSafety";
import { detailValueToPlainText } from "@/../electron/shared/readDomain/features/codex/detailValueText";
import {
  listCodexEntriesForContext,
  type CodexContextEntry,
} from "@/features/codex/api";
import {
  createCodexMatcher,
  excludedAliasColumnUnreadable,
  parseAliases,
} from "@/features/codex/codexMatcher";
import { listContextDetailsByEntryIds } from "@/features/codex/detailApi";
import {
  listDetailOverridesByPhaseIds,
  listPhasesByEntryIds,
} from "@/features/codex/phaseApi";
import { extractPlainText } from "@/features/codex/prosemirrorTextExtractor";
import {
  listPlotThreadLinks,
  listPlotThreads,
  type PlotThreadLinkRow,
  type PlotThreadRow,
} from "@/features/plot-threads/api";
import type { ExistingPlotThreadRef } from "@/features/plot-threads/extraction/existingThreadMatcher";
import type { NarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/types";
import type {
  PlotThreadHypothesisPayload,
  PlotThreadMarkerCandidate,
} from "@/features/narrative-extraction/ir/inferences/plotThreadHypothesis";
import type { PlotReviewInput } from "./aiTasks/plotReviewExtractionCore";
import {
  selectD4CodexEntries,
  type D4CodexSelectionInput,
  type D4CodexEntryRow,
} from "./d4CodexSelection";
import type { D4PlotReviewUnitsInput } from "./d4PlotReviewUnits";
import { D4_SEND_LIMITS } from "./d4SendLimits";

type Thread = Pick<PlotThreadRow, "projectId" | "id" | "version" | "name">;
type Link = Pick<
  PlotThreadLinkRow,
  "threadId" | "id" | "version" | "nodeId" | "phaseType"
>;
type Entry = Pick<
  CodexContextEntry,
  | "projectId"
  | "id"
  | "name"
  | "version"
  | "aliases"
  | "excludedAliases"
  | "contextMode"
  | "content"
  | "summary"
>;

export interface PlotReviewContextServices {
  listCodexEntriesForContext: (projectId: string) => Promise<Entry[]>;
  listContextDetailsByEntryIds: typeof listContextDetailsByEntryIds;
  listPhasesByEntryIds: typeof listPhasesByEntryIds;
  listDetailOverridesByPhaseIds: typeof listDetailOverridesByPhaseIds;
  listPlotThreads: (projectId: string) => Promise<Thread[]>;
  listPlotThreadLinks: (projectId: string) => Promise<Link[]>;
}

export const defaultPlotReviewContextServices: PlotReviewContextServices = {
  listCodexEntriesForContext,
  listContextDetailsByEntryIds,
  listPhasesByEntryIds,
  listDetailOverridesByPhaseIds,
  listPlotThreads,
  listPlotThreadLinks,
};

export function belongsToProject(row: object, projectId: string) {
  return !("projectId" in row) || row.projectId === projectId;
}

export async function readPlotReviewContext(
  projectId: string,
  snapshot: NarrativeCorpusSnapshot,
  options: Pick<
    PlotReviewInput,
    "language" | "customInstruction" | "capsMaxOutputTokens"
  >,
  phase: Pick<D4CodexSelectionInput, "sceneTimeIndex" | "phaseResolutionMode">,
  services: PlotReviewContextServices,
) {
  const rows = await services.listCodexEntriesForContext(projectId);
  const ids = rows.map((row) => row.id);
  const entryIds = new Set(ids);
  if (
    ids.length !== entryIds.size ||
    rows.some((row) => row.projectId !== projectId)
  )
    return null;
  const phases = await services.listPhasesByEntryIds(ids);
  if (
    phases.some(
      (p) => !entryIds.has(p.entryId) || !belongsToProject(p, projectId),
    )
  )
    return null;
  const phaseIds = new Set(phases.map((p) => p.id));
  const phaseDetailOverrides = await services.listDetailOverridesByPhaseIds([
    ...phaseIds,
  ]);
  if (
    phaseDetailOverrides.some(
      (o) => !phaseIds.has(o.phaseId) || !belongsToProject(o, projectId),
    )
  )
    return null;

  // 文脈対象の定義と保存値は同じ問い合わせで得られる。値が未入力の定義も残す。
  const details = new Map<string, D4CodexEntryRow["details"][number][]>();
  for (const d of await services.listContextDetailsByEntryIds(ids)) {
    if (!entryIds.has(d.entryId) || !belongsToProject(d, projectId))
      return null;
    const fields = details.get(d.entryId) ?? [];
    fields.push({
      definitionId: d.definitionId,
      label: d.fieldName,
      fieldType: d.fieldType,
      includeInContext: true,
      baseValue: d.value,
    });
    details.set(d.entryId, fields);
  }
  const entries = rows.map(
    ({
      id,
      name,
      aliases,
      excludedAliases,
      content,
      summary,
      contextMode,
    }) => ({
      id,
      name,
      content,
      summary,
      contextMode,
      aliases: excludedAliasColumnUnreadable(excludedAliases)
        ? []
        : parseAliases(aliases),
      excludedAliases: parseAliases(excludedAliases),
      details: details.get(id) ?? [],
    }),
  );
  const threads = await services.listPlotThreads(projectId);
  if (threads.some((t) => t.projectId !== projectId)) return null;
  const links = await services.listPlotThreadLinks(projectId);
  const existingThreadNames = threads.map((t) => t.name);
  const { scenes, codexEntries, digest, counts } = await selectD4CodexEntries({
    scenes: snapshot.documents.map((d) => ({
      sceneId: d.origin.nodeId,
      title: d.title,
      bodyText: d.canonical.text,
      orderIndex: d.orderIndex,
      nodeType: "scene",
      contextMode: null,
    })),
    entries,
    phases,
    phaseDetailOverrides,
    ...phase,
    matchText: async (text, targets) =>
      createCodexMatcher(
        targets.map((t) => ({
          ...t,
          aliases: [...t.aliases],
          excludedAliases: [...t.excludedAliases],
        })),
      )(text),
    plainText: extractPlainText,
    detailPlainText: detailValueToPlainText,
    budget: D4_SEND_LIMITS,
    extraCoverage: {
      existingThreadNames,
      language: options.language,
      customInstruction: options.customInstruction,
      versions: snapshot.documents.map((d) => d.origin.sourceVersion),
      entries,
      phases,
      phaseDetailOverrides,
      phaseResolutionMode: phase.phaseResolutionMode,
    },
  });
  const input: PlotReviewInput = {
    ...options,
    scenes,
    codexEntries,
    existingThreadNames,
    planDigest: digest,
    unreadableMark: unreadableSummaryMark(options.language),
    counts: {
      droppedEntries:
        counts.gateExcluded + counts.overCharBudget + counts.overEntryBudget,
      detailsExcluded: counts.detailsExcluded,
    },
  };
  return { input, threads, links };
}

type RowIdentity = { id: string; version: number };
type Marker = {
  ref: string;
  documentRef: string;
  phaseType: Link["phaseType"];
};

export function buildPlotReviewCatalog(
  projectId: string,
  threads: Thread[],
  links: Link[],
  sceneDocumentRefs: D4PlotReviewUnitsInput["sceneDocumentRefs"],
) {
  const threadRows = new Map<ExistingPlotThreadRef, RowIdentity>();
  const markerRows = new Map<string, RowIdentity>();
  const byId = new Map<string, ExistingPlotThreadRef>();
  const markers = new Map<ExistingPlotThreadRef, Marker[]>();
  for (const { id, version } of threads) {
    if (version === undefined || byId.has(id)) return null;
    const ref: ExistingPlotThreadRef = `PT${String(byId.size + 1).padStart(4, "0")}`;
    byId.set(id, ref);
    threadRows.set(ref, { id, version });
    markers.set(ref, []);
  }
  for (const link of links) {
    const thread = byId.get(link.threadId);
    if (!thread || !belongsToProject(link, projectId)) return null;
    const documentRef = sceneDocumentRefs.get(link.nodeId);
    if (!documentRef) continue;
    if (link.version === undefined) return null;
    const ref = `PM${String(markerRows.size + 1).padStart(4, "0")}`;
    markerRows.set(ref, { id: link.id, version: link.version });
    markers.get(thread)!.push({ ref, documentRef, phaseType: link.phaseType });
  }
  const catalog: D4PlotReviewUnitsInput["catalog"] = threads.map(
    ({ id, name }) => {
      const ref = byId.get(id)!;
      return {
        ref,
        name,
        // 種類は未保存。確認候補の固定値 composite と一致させず、名前だけでの照合に留める。
        coreKind: "process",
        markerDocumentRefs: markers.get(ref)!.map((m) => m.documentRef),
      };
    },
  );
  function resolveExistingMarker(
    {
      existingResolution,
    }: Pick<PlotThreadHypothesisPayload, "existingResolution">,
    candidate: Pick<PlotThreadMarkerCandidate, "documentRef" | "primaryPhase">,
  ): ReturnType<D4PlotReviewUnitsInput["resolveExistingMarker"]> {
    if (existingResolution.status !== "resolved") return { status: "absent" };
    const placed = markers
      .get(existingResolution.ref)
      ?.filter((m) => m.documentRef === candidate.documentRef);
    if (!placed?.length) return { status: "absent" };
    const same = placed.find((m) => m.phaseType === candidate.primaryPhase);
    return same
      ? { status: "same", markerRef: same.ref }
      : {
          status: "same-scene-different-phase",
          markerRefs: placed.map((m) => m.ref),
        };
  }
  return { catalog, resolveExistingMarker, threadRows, markerRows };
}

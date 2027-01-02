import type { JSONContent } from "@tiptap/core";
import { decideCodexAiVisibility } from "@/../electron/shared/readDomain/features/codex/context/codexAiVisibility";
import {
  findEffectiveOverridePhase,
  resolveApplicablePhases,
} from "@/../electron/shared/readDomain/features/codex/context/resolveApplicablePhases";
import { mentionIdsInDocs } from "@/../electron/shared/readDomain/lib/prosemirror";
import { resolveAiPhaseMode } from "@/features/codex/context/aiPhaseResolution";
import { isCodexMentionAttrs } from "@/features/codex/context/codexMentionText";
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
import { buildD4SourceSnapshot, type D4SourceInput } from "./d4Source";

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

type PhaseContext = Pick<
  D4CodexSelectionInput,
  "sceneTimeIndex" | "phaseResolutionMode"
>;

function visibleNames(
  sceneIds: readonly string[],
  entries: Entry[],
  phases: D4CodexSelectionInput["phases"],
  { sceneTimeIndex, phaseResolutionMode }: PhaseContext,
) {
  const names = new Map<string, string>();
  if (!entries.length) return names;
  const resolutionMode = resolveAiPhaseMode(phaseResolutionMode);
  if (resolutionMode.kind !== "resolved") return names;
  const context = { entries, phases, sceneTimeIndex, resolutionMode };
  const base = decideCodexAiVisibility({ ...context, sceneId: null });
  for (const { id, name } of entries) {
    if (base.texts.has(id)) names.set(id, name);
  }
  if (!names.size) return names;
  const byEntry = new Map<string, (typeof phases)[number][]>();
  for (const phase of phases) {
    const list = byEntry.get(phase.entryId) ?? [];
    list.push(phase);
    byEntry.set(phase.entryId, list);
  }
  for (const sceneId of sceneIds) {
    const { hidden, anchor } = decideCodexAiVisibility({ ...context, sceneId });
    for (const id of hidden) names.delete(id);
    // 会話の解決が飛ばす非公開の段階も、筋の項目選別と同じく閉じる。
    for (const [id, list] of byEntry) {
      if (!names.has(id)) continue;
      const applicable = resolveApplicablePhases({
        phases: list,
        index: sceneTimeIndex,
        mode: resolutionMode.mode,
        anchor,
      });
      if (
        findEffectiveOverridePhase(applicable, "contextModeOverride")
          ?.contextModeOverride === "hidden"
      )
        names.delete(id);
    }
  }
  return names;
}

function projectMentions(content: string, names: ReadonlyMap<string, string>) {
  if (!content.includes('"mention"') && !content.includes("\\u"))
    return content;
  let doc: JSONContent;
  try {
    doc = JSON.parse(content);
  } catch {
    // 壊れた JSON は写しの作成時に元の場面とともに診断する。
    return content;
  }
  function visit(node: JSONContent) {
    if (node.type === "mention") {
      const id: unknown = node.attrs?.id;
      const name =
        isCodexMentionAttrs(node.attrs) &&
        typeof id === "string" &&
        id &&
        names.get(id);
      if (name) node.attrs = { id, label: name };
      else {
        // 写しだけで空の親文字に置換し、平文は空、元の文書での占有幅は一つに保つ。
        node.type = "ruby";
        node.attrs = { base: "" };
      }
    } else node.content?.forEach(visit);
  }
  visit(doc);
  return JSON.stringify(doc);
}

export async function readPlotReviewContext(
  projectId: string,
  source: D4SourceInput,
  options: Pick<
    PlotReviewInput,
    "language" | "customInstruction" | "capsMaxOutputTokens"
  >,
  phase: PhaseContext,
  coverage: D4PlotReviewUnitsInput["coverage"],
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
  const mentioned = new Set(
    mentionIdsInDocs(source.rows.map((r) => r.content)),
  );
  const names = visibleNames(
    source.sceneIds,
    rows.filter((row) => mentioned.has(row.id)),
    phases.filter((p) => mentioned.has(p.entryId)),
    phase,
  );
  const result = await buildD4SourceSnapshot({
    ...source,
    rows: source.rows.map((row) => ({
      ...row,
      content: projectMentions(row.content, names),
    })),
  });
  if (!result.ok) return result;
  const { snapshot } = result;
  const threads = await services.listPlotThreads(projectId);
  if (threads.some((t) => t.projectId !== projectId)) return null;
  const links = await services.listPlotThreadLinks(projectId);
  if (links.some((link) => !belongsToProject(link, projectId))) return null;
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
      ...options,
      coverage,
      index: Array.from(phase.sceneTimeIndex.readingOrder.keys(), (id) => [
        id,
        phase.sceneTimeIndex.explicitStoryOrder.get(id),
      ]),
      threads: threads.map(({ id, name, version }) => [id, name, version]),
      links: links.map(({ id, threadId, version, nodeId, phaseType }) => [
        id,
        threadId,
        version,
        nodeId,
        phaseType,
      ]),
      entryVersions: rows.map((row) => row.version),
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
  return { ok: true, input, threads, links, snapshot } as const;
}

type RowIdentity = { id: string; version: number };
type Marker = {
  ref: string;
  documentRef: string;
  phaseType: Link["phaseType"];
};

export function buildPlotReviewCatalog(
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
    if (!thread) return null;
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

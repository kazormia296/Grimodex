import { AGENT_RUN_NOTIFY_ENABLED } from "@/application/chat/agentRunNotifyAvailability";
import type { InjectionExposureEvidence } from "../agentRunInjectionExposure";
import type {
  CodexContextEntry,
  CodexContextMetadataEntry,
  CodexEntry,
} from "@/features/codex/api";
import type { ContextDecision } from "@/features/ai-context/types";
import type {
  CodexEntryPhase,
  CodexPhaseDetailOverride,
} from "@/features/codex/phaseApi";
import type {
  ResolvedCodexState,
  SceneTimeIndex,
  TemporalAnchor,
} from "@/features/codex/phaseResolver";
import { formatTimelineContext } from "@/features/codex/phaseResolver";
import {
  canExposeResolvedCodexIdentity,
  canIncludeResolvedCodexContext,
  materializeResolvedCodexContext,
  contextSummary,
} from "@/features/codex/context/resolvedCodexContext";
import { resolveCodexContextsForAi } from "@/features/codex/context/resolveCodexContextsForAi";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import {
  closeResolvedCodexForUnresolvableScene,
  listEntryIdsClosedForAi,
} from "@/../electron/shared/readDomain/features/codex/context/codexAiVisibility";
import {
  collectBudgetedDescendantIds,
  computeChildrenTokenBudget,
  getChildrenFromArray,
  getDescendantsBFS,
} from "@/features/codex/childrenBudget";
import { detailValueToPlainText } from "@/features/codex/detailCleanup";
import { extractPlainText } from "@/features/codex/prosemirrorTextExtractor";
import {
  findReverseMentioningEntries,
  getEntryScanText,
} from "@/features/codex/codexCrossMentions";
import type { CodexMatchTarget } from "@/features/codex/codexMatcher";
import type { CodexRelationRow } from "@/features/codex/codexRelationApi";
import { expandCodexRelationsBFS } from "@/features/codex/relationExpansion";
import {
  getAllProjectScenesInOrder,
  getAncestorFolders,
  getDescendantScenesInOrder,
  type TreeNodeData,
} from "@/features/tree/treeStore";
import type { Snippet } from "@/features/snippets/api";
// 断片の本文を読む口（登録は起動時。trash-bin の読み手と同じ文字になる）。
import { readSnippetBody } from "@/features/trash-bin/snippetBodyReader";
import type {
  PinnedCodexEntryWithData,
  PinnedSnippetEntryWithData,
} from "../../chatApi";
import {
  countTokens,
  type BuildSystemPromptInput,
  type CodexContext,
  type PinnedCodexContext,
  type PinnedSnippetContext,
  type ProjectContext,
} from "../../contextBuilder";
import type { NonSceneTurnContextRequest } from "../turnContextRequest";
import { CHAT_APPROVED_CODEX_RANK_ENABLED } from "../approvedCodexRankAvailability";
import { loadApprovedCodexRanker } from "../approvedCodexRankReader";
import type { ContextDiagnostic } from "../contextPlannerDeps";
import {
  orderEntriesByIds,
  retryCodexVisibilityConflict,
  type CheckCodexVisibility,
  type RetryCodexUse,
  type RetrySelection,
  stripCodexContent,
  toCodexContextIndexEntries,
  uniqueIds,
  type CodexContextIndexEntry,
  type CodexNameLookupEntry,
} from "./codexContextIndex";

export type NonSceneScopeAnchor =
  | { kind: "codex"; id: string; name: string }
  | { kind: "snippet"; id: string; title: string };

export interface NonSceneContextCollection {
  promptInput: BuildSystemPromptInput;
  detectedEntries: CodexContextEntry[];
  alwaysEntries: CodexContextEntry[];
  scopeAnchor: NonSceneScopeAnchor | null;
  projectOutline: string | undefined;
  chapterOutlines: Array<{ title: string; outline: string }>;
  diagnostics: ContextDiagnostic[];
}

export interface AggregatedSceneInput {
  onBeatPov?: (id: string) => void;
  anchorId: string;
  anchorTitle: string;
  descendants: TreeNodeData[];
  includeBodies: boolean;
  activeSceneId: string | null;
  prefacePolicy: "folder" | "project";
  allEntries: CodexContextIndexEntry[];
  /** Mention-only candidates; always entries remain available for derived labels. */
  detectableEntries: CodexContextIndexEntry[];
  allNodes?: TreeNodeData[];
  agentMode: boolean;
  injectBeats: boolean;
}

export interface AggregatedSceneResult {
  aggregateBeatHasPov?: boolean;
  aggregatedScene: { id: string; title: string; content: string };
  aggregatedDetected: CodexContextEntry[];
}

export interface CodexScopeBlocks {
  selectedPinned: PinnedCodexContext;
  relatedMentioned: CodexContext[];
  relationExpanded: CodexContext[];
}

export interface NonSceneContextSourceDeps {
  retryUse?: RetryCodexUse;
  retrySelection?: RetrySelection;
  injectionExposure?: InjectionExposureEvidence;
  fetchProjectContext: (projectId: string) => Promise<ProjectContext | null>;
  listCodexEntries: (projectId: string) => Promise<CodexContextEntry[]>;
  listCodexContextMetadata: (
    projectId: string,
  ) => Promise<CodexContextMetadataEntry[]>;
  listCodexEntriesByIds: (
    projectId: string,
    ids: readonly string[],
  ) => Promise<CodexContextEntry[]>;
  getTemporalResolution: (projectId: string) => {
    sceneTimeIndex: SceneTimeIndex;
    resolutionMode: unknown;
  };
  listPhases: (entryIds: string[]) => Promise<CodexEntryPhase[]>;
  listPhaseDetailOverrides: (
    phaseIds: string[],
  ) => Promise<CodexPhaseDetailOverride[]>;
  listRawDetailValues: (
    entryIds: string[],
  ) => Promise<
    Array<{ entryId: string; definitionId: string; value: string | null }>
  >;
  findMentionedEntries: (
    text: string,
    entries: CodexMatchTarget[],
  ) => Promise<CodexMatchTarget[]>;
  listCodexRelations: (projectId: string) => Promise<CodexRelationRow[]>;
  loadMentionedScenes: (
    projectId: string,
    ids: readonly string[],
  ) => Promise<Array<{ id: string; title: string; content: string }>>;
  getSnippet: (
    projectId: string,
    snippetId: string,
  ) => Promise<Snippet | undefined>;
  buildAggregatedScene: (
    input: AggregatedSceneInput,
  ) => Promise<AggregatedSceneResult | null>;
  listPinnedCodex: (sessionId: string) => Promise<PinnedCodexEntryWithData[]>;
  listPinnedSnippets: (
    sessionId: string,
  ) => Promise<PinnedSnippetEntryWithData[]>;
  listContextDetails: (entryIds: string[]) => Promise<
    Array<{
      entryId: string;
      definitionId: string;
      fieldName: string;
      fieldType: string;
      value: string | null;
    }>
  >;
  loadMapBoardMarkdown: (
    request: NonSceneTurnContextRequest,
    entries: CodexNameLookupEntry[],
    retryUse?: RetryCodexUse,
  ) => Promise<string | undefined>;
}

export function createNonSceneContextSourceDeps(
  overrides: Partial<NonSceneContextSourceDeps> = {},
): NonSceneContextSourceDeps {
  const deps: NonSceneContextSourceDeps = {
    fetchProjectContext: async () => null,
    listCodexEntries: async () => [],
    listCodexContextMetadata: async () => [],
    listCodexEntriesByIds: async () => [],
    getTemporalResolution: () => ({
      sceneTimeIndex: buildSceneTimeIndex([]),
      resolutionMode: "reading",
    }),
    listPhases: async () => [],
    listPhaseDetailOverrides: async () => [],
    listRawDetailValues: async () => [],
    findMentionedEntries: async () => [],
    listCodexRelations: async () => [],
    loadMentionedScenes: async () => [],
    getSnippet: async () => undefined,
    buildAggregatedScene: async () => null,
    listPinnedCodex: async () => [],
    listPinnedSnippets: async () => [],
    listContextDetails: async () => [],
    loadMapBoardMarkdown: async () => undefined,
    ...overrides,
  };
  if (!overrides.listCodexContextMetadata) {
    deps.listCodexContextMetadata = async (projectId) =>
      (await deps.listCodexEntries(projectId)).map(stripCodexContent);
  }
  if (!overrides.listCodexEntriesByIds) {
    deps.listCodexEntriesByIds = async (projectId, ids) =>
      orderEntriesByIds(ids, await deps.listCodexEntries(projectId));
  }
  return deps;
}

function parseAliases(json: string | null | undefined): string[] | undefined {
  if (!json) return undefined;
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return undefined;
    const aliases = value.filter(
      (entry): entry is string => typeof entry === "string",
    );
    return aliases.length > 0 ? aliases : undefined;
  } catch {
    return undefined;
  }
}

function parseTags(json: string | null | undefined): string[] | undefined {
  if (!json) return undefined;
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return undefined;
    const tags = value
      .map((entry): string | undefined => {
        if (typeof entry === "string") return entry;
        if (entry && typeof entry === "object" && "name" in entry) {
          const name = (entry as { name: unknown }).name;
          return typeof name === "string" ? name : undefined;
        }
        return undefined;
      })
      .filter((entry): entry is string => Boolean(entry));
    return tags.length > 0 ? tags : undefined;
  } catch {
    return undefined;
  }
}

function stableSortById<T extends { id: string }>(entries: T[]): T[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort(
      (left, right) =>
        left.entry.id.localeCompare(right.entry.id) || left.index - right.index,
    )
    .map(({ entry }) => entry);
}

function buildChildrenCtxForEntry(
  entry: Pick<CodexEntry, "id" | "childrenBudget">,
  allEntries: CodexContextEntry[],
  l4Budget: number,
  excludeIds?: Set<string>,
  resolvedById?: ReadonlyMap<string, ResolvedCodexState>,
  exposure?: InjectionExposureEvidence,
  inFocus = false,
  retryUse?: RetryCodexUse,
): string | undefined {
  const preset = entry.childrenBudget ?? "compact";
  if (preset === "none") return undefined;
  const budget = computeChildrenTokenBudget(preset, l4Budget);
  if (budget <= 0) return undefined;
  const lines: string[] = [];
  let usedTokens = 0;
  const childIds =
    AGENT_RUN_NOTIFY_ENABLED && exposure ? ([] as string[]) : undefined;
  for (const descendant of getDescendantsBFS(entry.id, allEntries)) {
    if (excludeIds?.has(descendant.id)) continue;
    const resolved = resolvedById?.get(descendant.id);
    const mode = resolved?.contextMode ?? descendant.contextMode;
    if (!canExposeResolvedCodexIdentity(mode, "child")) continue;

    const resolvedSummary = contextSummary(descendant, resolved);
    const resolvedContent = resolved ? resolved.content : descendant.content;
    const summary =
      resolvedSummary?.trim() || extractPlainText(resolvedContent) || "";
    const line =
      canIncludeResolvedCodexContext(mode, "child") && summary
        ? `  - ${descendant.name}: ${summary}`
        : `  - ${descendant.name} (${descendant.type}; id: ${descendant.id})`;
    const lineTokens = countTokens(line);
    if (usedTokens + lineTokens > budget) break;
    if (AGENT_RUN_NOTIFY_ENABLED) childIds?.push(descendant.id);
    retryUse?.used(descendant.id, inFocus ? "FOCUS" : `codex:${entry.id}`);
    lines.push(line);
    usedTokens += lineTokens;
  }
  if (AGENT_RUN_NOTIFY_ENABLED && childIds?.length) {
    if (exposure && inFocus) exposure.focusChildren = childIds;
    else exposure?.children.set(entry.id, childIds);
  }
  return lines.join("\n") || undefined;
}

async function enrichWithCustomDetails<T extends CodexContext>(
  entries: T[],
  allEntries: readonly CodexNameLookupEntry[],
  resolvedById: ReadonlyMap<string, ResolvedCodexState>,
  deps: NonSceneContextSourceDeps,
  inFocus = false,
): Promise<T[]> {
  if (entries.length === 0) return entries;
  const details = await deps.listContextDetails(
    entries.map((entry) => entry.id),
  );
  const byEntryId = new Map<
    string,
    Array<{ fieldName: string; value: string }>
  >();
  for (const detail of details) {
    const resolvedValue = resolvedById
      .get(detail.entryId)
      ?.detailValues.get(detail.definitionId);
    // null is an explicit phase clear; only undefined falls back to Base.
    const effectiveValue =
      resolvedValue === undefined ? detail.value : resolvedValue;
    if (effectiveValue == null) continue;
    const value =
      detail.fieldType === "codex_reference"
        ? (allEntries.find((entry) => entry.id === effectiveValue)?.name ?? "")
        : detailValueToPlainText(effectiveValue);
    if (!value.trim()) continue;
    if (detail.fieldType === "codex_reference")
      deps.retryUse?.used(
        effectiveValue,
        inFocus ? "FOCUS" : `codex:${detail.entryId}`,
      );
    const values = byEntryId.get(detail.entryId) ?? [];
    if (AGENT_RUN_NOTIFY_ENABLED && detail.fieldType === "codex_reference") {
      deps.injectionExposure?.referenceDetails.add(detail.entryId);
    }
    values.push({ fieldName: detail.fieldName, value });
    byEntryId.set(detail.entryId, values);
  }
  return entries.map((entry) => {
    const customDetails = byEntryId.get(entry.id);
    return customDetails?.length ? { ...entry, customDetails } : entry;
  });
}

async function resolveEntriesForContext(
  entries: CodexContextEntry[],
  anchor: TemporalAnchor,
  request: NonSceneTurnContextRequest,
  deps: NonSceneContextSourceDeps,
) {
  const entryIds = entries.map((entry) => entry.id);
  const phases = entryIds.length > 0 ? await deps.listPhases(entryIds) : [];
  const overrides =
    phases.length > 0
      ? await deps.listPhaseDetailOverrides(phases.map((phase) => phase.id))
      : [];
  const rawDetails =
    entryIds.length > 0 ? await deps.listRawDetailValues(entryIds) : [];
  const baseDetailsByEntry = new Map<string, Map<string, string | null>>();
  for (const detail of rawDetails) {
    const values = baseDetailsByEntry.get(detail.entryId) ?? new Map();
    values.set(detail.definitionId, detail.value);
    baseDetailsByEntry.set(detail.entryId, values);
  }
  const { sceneTimeIndex, resolutionMode } = deps.getTemporalResolution(
    request.projectId,
  );
  const resolved = resolveCodexContextsForAi({
    entries,
    phases,
    phaseDetailOverrides: overrides,
    baseDetailsByEntry,
    anchor,
    sceneTimeIndex,
    resolutionMode,
  });
  // DR-MP4-41: when the current scene cannot be resolved (no scene, or an id the
  // reading order does not have; the codex scope's latest is not one) the Phases
  // were not applied, so an entry one of them hides is hidden. DR-MP4-46: an entry
  // that has a hiding Phase whose anchor scene the resolver cannot place (null,
  // deleted, archived) is hidden for every anchor, the codex scope's latest
  // included, because the resolver skips such a Phase. Every consumer of this
  // function (the index and the full bodies) reads the mode set here.
  const closedIds = listEntryIdsClosedForAi({
    anchor,
    sceneTimeIndex,
    phasesByEntry: resolved.phasesByEntry,
  });
  return {
    ...resolved,
    resolvedById: closeResolvedCodexForUnresolvableScene(
      resolved.resolvedById,
      closedIds,
    ),
    resolutionMode,
  };
}

async function buildResolvedCodexScopeBlocks(input: {
  request: NonSceneTurnContextRequest;
  selectedEntryId: string;
  effectiveEntries: CodexContextEntry[];
  mentionEligibleEntries: CodexContextEntry[];
  identityEligibleEntries: CodexContextEntry[];
  resolvedById: ReadonlyMap<string, ResolvedCodexState>;
  phasesByEntry: ReadonlyMap<string, CodexEntryPhase[]>;
  lang?: string | null;
  deps: NonSceneContextSourceDeps;
}): Promise<CodexScopeBlocks | null> {
  const {
    request,
    selectedEntryId,
    effectiveEntries,
    mentionEligibleEntries,
    identityEligibleEntries,
    resolvedById,
    phasesByEntry,
    lang,
    deps,
  } = input;
  const selected = effectiveEntries.find(
    (entry) => entry.id === selectedEntryId,
  );
  if (
    !selected ||
    !canIncludeResolvedCodexContext(selected.contextMode, "active-scope")
  ) {
    return null;
  }
  const resolved = resolvedById.get(selected.id);
  if (!resolved) return null;

  const phases = phasesByEntry.get(selected.id) ?? [];
  const phaseById = new Map(phases.map((phase) => [phase.id, phase] as const));
  const appliedPhases = resolved.appliedPhaseIds.flatMap((phaseId) => {
    const phase = phaseById.get(phaseId);
    return phase ? [phase] : [];
  });
  const timelinePhases = appliedPhases.map((phase) => ({
    label: phase.label,
    anchorTitle:
      request.sourceSnapshot.treeNodes.find(
        (node) => node.id === phase.anchorNodeId,
      )?.title ??
      phase.anchorNodeId ??
      "",
    summaryOverride: phase.summaryOverride,
  }));
  const finalContent = extractPlainText(selected.content) || "";
  const timelineText =
    timelinePhases.length > 0
      ? formatTimelineContext(selected, timelinePhases, resolved, lang)
      : "";
  const childrenContext = buildChildrenCtxForEntry(
    selected,
    effectiveEntries,
    60_000,
    new Set([selected.id]),
    resolvedById,
    AGENT_RUN_NOTIFY_ENABLED ? deps.injectionExposure : undefined,
    true,
    deps.retryUse,
  );
  const aliases = parseAliases(selected.aliases);
  const tags = parseTags(selected.tagsCache);
  const activePhase = resolved.activePhaseId
    ? phaseById.get(resolved.activePhaseId)
    : undefined;
  let selectedPinned: PinnedCodexContext = {
    id: selected.id,
    type: selected.type,
    name: selected.name,
    summary: resolved.summary ?? "",
    fullContent:
      [finalContent, timelineText].filter(Boolean).join("\n\n") || undefined,
    withChildren: false,
    ...(aliases ? { aliases } : {}),
    ...(tags ? { tags } : {}),
    ...(childrenContext ? { childrenContext } : {}),
    ...(activePhase ? { phaseLabel: activePhase.label } : {}),
  };
  selectedPinned = (
    await enrichWithCustomDetails(
      [selectedPinned],
      [selected, ...identityEligibleEntries],
      resolvedById,
      deps,
      true,
    )
  )[0]!;

  const detectable = mentionEligibleEntries.filter(
    (entry) => entry.id !== selected.id,
  );
  const detectableIds = new Set(detectable.map((entry) => entry.id));
  const forwardMatched = await deps.findMentionedEntries(
    getEntryScanText(selected),
    detectable,
  );
  const reverseMatched = findReverseMentioningEntries(
    {
      id: selected.id,
      name: selected.name,
      type: selected.type,
      aliases: selected.aliases,
      excludedAliases: selected.excludedAliases,
    },
    detectable,
  );
  const effectiveById = new Map(
    effectiveEntries.map((entry) => [entry.id, entry] as const),
  );
  const relatedIds = new Set<string>();
  const relatedMentioned: CodexContext[] = [];
  for (const match of [...forwardMatched, ...reverseMatched]) {
    if (
      match.id === selected.id ||
      relatedIds.has(match.id) ||
      !detectableIds.has(match.id)
    ) {
      continue;
    }
    const entry = effectiveById.get(match.id);
    if (!entry || entry.contextMode !== "mentioned") continue;
    relatedIds.add(entry.id);
    relatedMentioned.push({
      id: entry.id,
      type: entry.type,
      name: entry.name,
      summary: "",
      relationVia: `referenced from ${selected.name}`,
    });
  }

  const relations = await deps
    .listCodexRelations(request.projectId)
    .catch(() => []);
  const relationContexts = expandCodexRelationsBFS(
    [selected.id],
    relations,
    [selected, ...identityEligibleEntries],
    // `always` targets are already selected as canonical global entries. Do
    // not re-add them as relation-only blocks, which would merge relationVia
    // over their full summary and silently downgrade the stronger trigger.
    new Set([
      selected.id,
      ...relatedIds,
      ...identityEligibleEntries
        .filter((entry) => entry.contextMode === "always")
        .map((entry) => entry.id),
    ]),
    { maxDepth: 1 },
  );
  const relationExpanded = relationContexts.map<CodexContext>((entry) => ({
    id: entry.id,
    type: entry.type,
    name: entry.name,
    summary: "",
    ...(entry.relationVia ? { relationVia: entry.relationVia } : {}),
  }));

  return { selectedPinned, relatedMentioned, relationExpanded };
}

/**
 * Collect non-scene sources using only an immutable turn request and explicit
 * adapters. Rendering and Zustand mutation are deliberately left to the
 * planner/composition root.
 */
export async function collectNonSceneContext(
  request: NonSceneTurnContextRequest,
  deps: NonSceneContextSourceDeps,
): Promise<NonSceneContextCollection> {
  return retryCodexVisibilityConflict(
    (check, retryUse) =>
      collectNonSceneAttempt(
        request,
        retryUse ? { ...deps, retryUse } : deps,
        check,
      ),
    deps.retrySelection,
  );
}

async function collectNonSceneAttempt(
  request: NonSceneTurnContextRequest,
  deps: NonSceneContextSourceDeps,
  check: CheckCodexVisibility,
): Promise<NonSceneContextCollection> {
  const diagnostics: ContextDiagnostic[] = [];
  const mentionedScenes = await deps.loadMentionedScenes(
    request.projectId,
    request.mentionedSceneIds,
  );
  const allNodes = [...request.sourceSnapshot.treeNodes];
  const foreignNode = allNodes.find(
    (node) => node.projectId !== request.projectId,
  );
  if (foreignNode) {
    throw new Error(
      `non-scene context tree project mismatch: ${foreignNode.projectId}`,
    );
  }
  if (request.scope.kind === "folder") {
    const folderScope = request.scope;
    if (
      !allNodes.some(
        (node) =>
          node.id === folderScope.folderId && node.nodeType === "folder",
      )
    ) {
      throw new Error("required folder context anchor is unavailable");
    }
  }
  if (
    request.scope.kind === "thread" &&
    !request.sourceSnapshot.plotThreadIds.includes(request.scope.threadId)
  ) {
    throw new Error("required thread context anchor is unavailable");
  }
  const scopeOutlines: Array<{ title: string; outline: string }> = [];
  if (request.containerScope === "folder" && request.scopeAnchorId) {
    const anchor = allNodes.find((node) => node.id === request.scopeAnchorId);
    const ancestors = getAncestorFolders(allNodes, request.scopeAnchorId);
    const chain = anchor ? [anchor, ...ancestors] : ancestors;
    for (const folder of chain) {
      if (folder.nodeType === "folder" && folder.synopsis?.trim()) {
        scopeOutlines.push({
          title: folder.title,
          outline: folder.synopsis.trim(),
        });
      }
    }
    scopeOutlines.reverse();
  }

  const [project, allMetadata] = await Promise.all([
    deps.fetchProjectContext(request.projectId),
    deps.listCodexContextMetadata(request.projectId),
  ]);
  const foreignEntry = allMetadata.find(
    (entry) => entry.projectId !== request.projectId,
  );
  if (foreignEntry) {
    throw new Error(
      `non-scene context project mismatch: ${foreignEntry.projectId}`,
    );
  }
  if (request.scope.kind === "codex") {
    const codexScope = request.scope;
    if (!allMetadata.some((entry) => entry.id === codexScope.entryId)) {
      throw new Error("required codex context anchor is unavailable");
    }
  }

  const temporalAnchor: TemporalAnchor =
    request.scope.kind === "codex"
      ? { kind: "latest" }
      : request.activeSceneId.trim()
        ? { kind: "scene", sceneId: request.activeSceneId }
        : { kind: "base" };
  const indexEntries = toCodexContextIndexEntries(allMetadata);
  const resolvedIndexContexts = await resolveEntriesForContext(
    indexEntries,
    temporalAnchor,
    request,
    deps,
  );
  const effectiveIndexEntries: CodexContextIndexEntry[] = indexEntries.map(
    (entry) => {
      const resolved = resolvedIndexContexts.resolvedById.get(entry.id);
      return resolved
        ? materializeResolvedCodexContext(
            entry,
            resolved,
            resolvedIndexContexts.phasesByEntry.get(entry.id),
          )
        : entry;
    },
  );
  const effectiveIndexById = new Map(
    effectiveIndexEntries.map((entry) => [entry.id, entry] as const),
  );
  const excludedAutoIds = new Set(request.excludedAutoEntryIds);
  type TemporalMetadata = NonNullable<
    BuildSystemPromptInput["contextTemporal"]
  >;
  const contextTemporal: TemporalMetadata =
    temporalAnchor.kind === "scene"
      ? { asOfSceneId: temporalAnchor.sceneId }
      : { fallbackReason: temporalAnchor.kind };
  const contextTemporalBySourceId: Record<string, TemporalMetadata> = {};
  for (const entry of effectiveIndexEntries) {
    const resolved = resolvedIndexContexts.resolvedById.get(entry.id);
    contextTemporalBySourceId[entry.id] = {
      ...contextTemporal,
      ...(resolved?.axisUsed ? { axis: resolved.axisUsed } : {}),
      ...(resolved?.activePhaseId ? { phaseId: resolved.activePhaseId } : {}),
      ...(resolved?.fallbackReason
        ? { fallbackReason: resolved.fallbackReason }
        : {}),
    };
  }
  const mentionEligibleIndexEntries = effectiveIndexEntries.filter(
    (entry) =>
      !excludedAutoIds.has(entry.id) &&
      canIncludeResolvedCodexContext(entry.contextMode, "current-mention"),
  );
  const mentionEligibleIds = new Set(
    mentionEligibleIndexEntries.map((entry) => entry.id),
  );
  const identityEligibleIndexEntries = effectiveIndexEntries.filter(
    (entry) =>
      !excludedAutoIds.has(entry.id) &&
      canExposeResolvedCodexIdentity(entry.contextMode, "relation"),
  );
  const mapIdentityEligibleIndexEntries = effectiveIndexEntries.filter(
    (entry) =>
      !excludedAutoIds.has(entry.id) &&
      canExposeResolvedCodexIdentity(entry.contextMode, "map-reference"),
  );
  const childIdentityEligibleIndexEntries = effectiveIndexEntries.filter(
    (entry) =>
      !excludedAutoIds.has(entry.id) &&
      canExposeResolvedCodexIdentity(entry.contextMode, "child"),
  );
  const childContentEligibleIds = new Set(
    childIdentityEligibleIndexEntries
      .filter((entry) =>
        canIncludeResolvedCodexContext(entry.contextMode, "child"),
      )
      .map((entry) => entry.id),
  );
  const matchedCurrentMentions = request.outgoingUserMessage.trim()
    ? await deps.findMentionedEntries(
        request.outgoingUserMessage,
        mentionEligibleIndexEntries,
      )
    : [];
  const structuredCurrentMentionIds = new Set([
    ...request.mentionedCodexIds,
    ...request.inputPinnedEntryIds,
  ]);
  const currentMentionIds = new Set([
    ...matchedCurrentMentions
      .map((entry) => entry.id)
      .filter((id) => mentionEligibleIds.has(id)),
    ...mentionEligibleIndexEntries
      .filter((entry) => structuredCurrentMentionIds.has(entry.id))
      .map((entry) => entry.id),
  ]);
  const currentMentionIndexEntries = stableSortById(
    mentionEligibleIndexEntries.filter((entry) =>
      currentMentionIds.has(entry.id),
    ),
  );
  const filterDetectedEntries = (
    entries: readonly CodexContextEntry[],
  ): CodexContextIndexEntry[] =>
    entries.filter((entry) => mentionEligibleIds.has(entry.id));

  const resolveFullEntries = async (ids: readonly string[]) => {
    const entries = await deps.listCodexEntriesByIds(
      request.projectId,
      uniqueIds(ids),
    );
    if (entries.some((entry) => entry.projectId !== request.projectId)) {
      throw new Error(
        `non-scene context project mismatch: ${entries.find((entry) => entry.projectId !== request.projectId)?.projectId}`,
      );
    }
    const resolved = await resolveEntriesForContext(
      entries,
      temporalAnchor,
      request,
      deps,
    );
    const effective = entries.map((entry) => {
      const state = resolved.resolvedById.get(entry.id);
      return state
        ? materializeResolvedCodexContext(
            entry,
            state,
            resolved.phasesByEntry.get(entry.id),
          )
        : entry;
    });
    check(effectiveIndexById, effective);
    if (AGENT_RUN_NOTIFY_ENABLED && deps.injectionExposure) {
      deps.injectionExposure.read(
        indexEntries,
        resolvedIndexContexts.resolvedById,
        resolvedIndexContexts.phasesByEntry,
      );
      deps.injectionExposure.read(
        entries,
        resolved.resolvedById,
        resolved.phasesByEntry,
      );
      if (aggregate?.aggregateBeatHasPov)
        deps.injectionExposure.aggregateBeatHasPov = true;
    }
    const byId = new Map(effective.map((entry) => [entry.id, entry] as const));
    return { effective, byId, resolved };
  };
  let snippetAnchor: Snippet | undefined;
  if (request.scope.kind === "snippet") {
    snippetAnchor = await deps.getSnippet(
      request.projectId,
      request.scope.snippetId,
    );
    if (!snippetAnchor) {
      throw new Error("required snippet context anchor is unavailable");
    }
  }
  if (request.projectId && !project) {
    throw new Error("required project context is unavailable");
  }

  let aggregate: AggregatedSceneResult | null = null;
  if (request.scope.kind === "thread") {
    const threadScope = request.scope;
    const memberIds = new Set(
      request.sourceSnapshot.plotThreadLinks
        .filter((link) => link.threadId === threadScope.threadId)
        .map((link) => link.nodeId),
    );
    const descendants = allNodes.filter(
      (node) => node.nodeType === "scene" && memberIds.has(node.id),
    );
    if (descendants.length > 0) {
      aggregate = await deps.buildAggregatedScene({
        onBeatPov: deps.retryUse && ((id) => deps.retryUse!.used(id, "FOCUS")),
        anchorId: threadScope.threadId,
        anchorTitle: threadScope.title,
        descendants,
        includeBodies: true,
        activeSceneId: request.activeSceneId,
        prefacePolicy: "folder",
        allEntries: identityEligibleIndexEntries,
        detectableEntries: mentionEligibleIndexEntries,
        agentMode: request.agentToolsAvailable,
        injectBeats: request.settings.injectBeats,
      });
    }
  } else if (request.scope.kind === "folder") {
    const folderScope = request.scope;
    const anchor = allNodes.find((node) => node.id === folderScope.folderId);
    if (anchor) {
      aggregate = await deps.buildAggregatedScene({
        onBeatPov: deps.retryUse && ((id) => deps.retryUse!.used(id, "L3")),
        anchorId: anchor.id,
        anchorTitle: anchor.title,
        descendants: getDescendantScenesInOrder(allNodes, anchor.id),
        includeBodies: request.includeBodies,
        activeSceneId: request.activeSceneId,
        prefacePolicy: "folder",
        allEntries: identityEligibleIndexEntries,
        detectableEntries: mentionEligibleIndexEntries,
        agentMode: request.agentToolsAvailable,
        injectBeats: request.settings.injectBeats,
      });
    }
  } else if (request.scope.kind === "project") {
    aggregate = await deps.buildAggregatedScene({
      onBeatPov: deps.retryUse && ((id) => deps.retryUse!.used(id, "L3")),
      anchorId: request.projectId,
      anchorTitle: project?.title ?? "Project",
      descendants: getAllProjectScenesInOrder(allNodes),
      includeBodies: request.includeBodies,
      activeSceneId: request.activeSceneId,
      prefacePolicy: "project",
      allEntries: identityEligibleIndexEntries,
      detectableEntries: mentionEligibleIndexEntries,
      allNodes,
      agentMode: request.agentToolsAvailable,
      injectBeats: request.settings.injectBeats,
    });
  }
  const aggregatedScene = aggregate?.aggregatedScene;
  const aggregatedDetected = filterDetectedEntries(
    aggregate?.aggregatedDetected ?? [],
  );

  const globalAlwaysIndexEntries = effectiveIndexEntries.filter(
    (entry) => entry.contextMode === "always" && !excludedAutoIds.has(entry.id),
  );
  const l4Budget = 60_000;
  const pinnedFromDb = request.sessionId
    ? await deps.listPinnedCodex(request.sessionId)
    : [];
  const manualPinnedFromDb = pinnedFromDb.filter(
    (entry) => entry.pinSource !== "chat_mention",
  );
  const allPinnedIds = new Set(manualPinnedFromDb.map((entry) => entry.id));
  const selectionReasonById = new Map<
    string,
    "current-mention" | "explicit-pin"
  >();
  for (const id of structuredCurrentMentionIds) {
    selectionReasonById.set(id, "current-mention");
  }
  for (const id of allPinnedIds) {
    selectionReasonById.set(id, "explicit-pin");
  }

  const contextDecisions = [...selectionReasonById].flatMap<ContextDecision>(
    ([id, reason]) => {
      const entry = effectiveIndexById.get(id);
      if (!entry) {
        return [
          {
            key: `codex:${id}`,
            status: "unavailable" as const,
            reason: "missing-source",
            tokensBefore: 0,
            tokensAfter: 0,
          },
        ];
      }
      if (!canIncludeResolvedCodexContext(entry.contextMode, reason)) {
        return [
          {
            key: `codex:${id}`,
            status: "excluded" as const,
            reason: `policy-${entry.contextMode}`,
            tokensBefore: 0,
            tokensAfter: 0,
          },
        ];
      }
      return [];
    },
  );
  const visiblePinnedIds = new Set(
    [...allPinnedIds].filter((id) => {
      const entry = effectiveIndexById.get(id);
      return entry
        ? canIncludeResolvedCodexContext(entry.contextMode, "explicit-pin")
        : false;
    }),
  );
  const manualDirectChildIds = new Set(
    manualPinnedFromDb.flatMap((pin) => {
      const parent = effectiveIndexById.get(pin.id);
      if (
        !pin.withChildren ||
        !parent ||
        !canIncludeResolvedCodexContext(parent.contextMode, "explicit-pin")
      ) {
        return [];
      }
      return getChildrenFromArray(pin.id, effectiveIndexEntries)
        .filter((child) => !allPinnedIds.has(child.id))
        .filter((child) =>
          canIncludeResolvedCodexContext(child.contextMode, "explicit-pin"),
        )
        .map((child) => child.id);
    }),
  );

  const activeTabCodexId =
    request.activeTab?.contentType === "codex" &&
    !(
      request.scope.kind === "codex" &&
      request.scope.entryId === request.activeTab.nodeId
    )
      ? request.activeTab.nodeId
      : null;
  const activeTabIndexEntry = activeTabCodexId
    ? effectiveIndexById.get(activeTabCodexId)
    : undefined;
  const activeTabReason =
    activeTabCodexId &&
    (allPinnedIds.has(activeTabCodexId) ||
      manualDirectChildIds.has(activeTabCodexId))
      ? "explicit-pin"
      : "active-tab";
  const visibleActiveTabCodexId =
    activeTabCodexId &&
    activeTabIndexEntry &&
    (activeTabReason === "explicit-pin" ||
      !excludedAutoIds.has(activeTabCodexId)) &&
    canIncludeResolvedCodexContext(
      activeTabIndexEntry.contextMode,
      activeTabReason,
    )
      ? activeTabCodexId
      : null;

  const codexScopeContentIds =
    request.scope.kind === "codex"
      ? [
          request.scope.entryId,
          ...mentionEligibleIndexEntries.map((entry) => entry.id),
          ...identityEligibleIndexEntries.map((entry) => entry.id),
        ]
      : [];
  const closureSeedIds = [
    ...globalAlwaysIndexEntries.map((entry) => entry.id),
    ...aggregatedDetected.map((entry) => entry.id),
    ...currentMentionIndexEntries.map((entry) => entry.id),
    ...visiblePinnedIds,
  ];
  const contentSeedIds = uniqueIds([
    ...globalAlwaysIndexEntries.map((entry) => entry.id),
    ...aggregatedDetected.map((entry) => entry.id),
    ...currentMentionIndexEntries.map((entry) => entry.id),
    ...visiblePinnedIds,
    ...manualDirectChildIds,
    ...codexScopeContentIds,
    ...(visibleActiveTabCodexId ? [visibleActiveTabCodexId] : []),
    ...[
      ...collectBudgetedDescendantIds(
        closureSeedIds,
        childIdentityEligibleIndexEntries,
      ),
    ].filter((id) => childContentEligibleIds.has(id)),
  ]);
  const resolvedFull = await resolveFullEntries(contentSeedIds);
  const effectiveEntries = resolvedFull.effective;
  const effectiveById = resolvedFull.byId;
  const resolvedContexts = resolvedFull.resolved;
  const automaticChildEntries = childIdentityEligibleIndexEntries.map(
    (entry) => effectiveById.get(entry.id) ?? entry,
  );
  for (const seedId of closureSeedIds) {
    const seed = effectiveById.get(seedId) ?? effectiveIndexById.get(seedId);
    if (seed && !automaticChildEntries.some((entry) => entry.id === seed.id)) {
      automaticChildEntries.push(seed);
    }
  }

  const mentionEligibleEntries = mentionEligibleIndexEntries
    .map((entry) => effectiveById.get(entry.id))
    .filter((entry): entry is CodexContextEntry => entry !== undefined);
  const identityEligibleEntries = identityEligibleIndexEntries
    .map((entry) => effectiveById.get(entry.id))
    .filter((entry): entry is CodexContextEntry => entry !== undefined);

  const codexBlocks =
    request.scope.kind === "codex"
      ? await buildResolvedCodexScopeBlocks({
          request,
          selectedEntryId: request.scope.entryId,
          effectiveEntries,
          mentionEligibleEntries,
          identityEligibleEntries,
          resolvedById: resolvedContexts.resolvedById,
          phasesByEntry: resolvedContexts.phasesByEntry,
          lang: project?.language,
          deps,
        })
      : null;
  if (request.scope.kind === "codex" && !codexBlocks) {
    throw new Error("required codex context anchor is unavailable or hidden");
  }

  const buildPinnedContext = (
    entry: CodexContextEntry,
    withChildren: boolean,
  ): PinnedCodexContext | null => {
    if (!canIncludeResolvedCodexContext(entry.contextMode, "explicit-pin")) {
      return null;
    }
    const directChildren = withChildren
      ? getChildrenFromArray(entry.id, effectiveEntries)
          .filter((child) => !allPinnedIds.has(child.id))
          .filter((child) =>
            canIncludeResolvedCodexContext(child.contextMode, "explicit-pin"),
          )
      : [];
    const children = directChildren.map<CodexContext>((child) => {
      const aliases = parseAliases(child.aliases);
      const tags = parseTags(child.tagsCache);
      const childResolved = resolvedContexts.resolvedById.get(child.id);
      const childPhases = resolvedContexts.phasesByEntry.get(child.id) ?? [];
      const childActivePhase = childResolved?.activePhaseId
        ? childPhases.find((phase) => phase.id === childResolved.activePhaseId)
        : undefined;
      return {
        id: child.id,
        type: child.type,
        name: child.name,
        summary: contextSummary(child, childResolved) ?? "",
        fullContent: extractPlainText(child.content) || undefined,
        ...(aliases ? { aliases } : {}),
        ...(tags ? { tags } : {}),
        ...(childActivePhase ? { phaseLabel: childActivePhase.label } : {}),
      };
    });
    const automaticChildExclusions = new Set([
      ...allPinnedIds,
      ...directChildren.map((child) => child.id),
    ]);
    const childrenContext = buildChildrenCtxForEntry(
      entry,
      automaticChildEntries,
      l4Budget,
      automaticChildExclusions,
      resolvedContexts.resolvedById,
      AGENT_RUN_NOTIFY_ENABLED ? deps.injectionExposure : undefined,
      false,
      deps.retryUse,
    );
    const aliases = parseAliases(entry.aliases);
    const tags = parseTags(entry.tagsCache);
    const resolved = resolvedContexts.resolvedById.get(entry.id);
    const phases = resolvedContexts.phasesByEntry.get(entry.id) ?? [];
    const activePhase = resolved?.activePhaseId
      ? phases.find((phase) => phase.id === resolved.activePhaseId)
      : undefined;
    return {
      id: entry.id,
      type: entry.type,
      name: entry.name,
      summary: contextSummary(entry, resolved) ?? "",
      fullContent: extractPlainText(entry.content) || undefined,
      withChildren,
      children: withChildren ? children : undefined,
      ...(aliases ? { aliases } : {}),
      ...(tags ? { tags } : {}),
      ...(childrenContext ? { childrenContext } : {}),
      ...(activePhase ? { phaseLabel: activePhase.label } : {}),
    };
  };

  const pinnedCodex = manualPinnedFromDb.flatMap((pin) => {
    const entry = effectiveById.get(pin.id);
    if (!entry) return [];
    const context = buildPinnedContext(entry, pin.withChildren);
    return context ? [context] : [];
  });

  let pinnedSnippets: PinnedSnippetContext[] = [];
  if (request.sessionId) {
    const snippetItems = await deps.listPinnedSnippets(request.sessionId);
    pinnedSnippets = snippetItems.map((snippet) => ({
      id: snippet.id,
      title: snippet.title,
      content: readSnippetBody(snippet.content) || snippet.title,
    }));
  }
  if (snippetAnchor) {
    pinnedSnippets = pinnedSnippets.filter(
      (snippet) => snippet.id !== snippetAnchor?.id,
    );
  }

  const explicitlyVisibleIds = new Set([
    ...visiblePinnedIds,
    ...manualDirectChildIds,
    ...(codexBlocks?.selectedPinned ? [codexBlocks.selectedPinned.id] : []),
  ]);
  const detailReferenceEntries = effectiveIndexEntries.filter(
    (entry) =>
      (!excludedAutoIds.has(entry.id) &&
        canExposeResolvedCodexIdentity(
          entry.contextMode,
          "detail-reference",
        )) ||
      (explicitlyVisibleIds.has(entry.id) &&
        canIncludeResolvedCodexContext(entry.contextMode, "explicit-pin")),
  );
  const pinnedContextsToEnrich = pinnedCodex.flatMap<CodexContext>((pinned) => [
    pinned,
    ...(pinned.children ?? []),
  ]);
  const enrichedPinnedContexts = await enrichWithCustomDetails(
    pinnedContextsToEnrich,
    detailReferenceEntries,
    resolvedContexts.resolvedById,
    deps,
  );
  const enrichedPinnedById = new Map(
    enrichedPinnedContexts.map((entry) => [entry.id, entry] as const),
  );
  let mergedPinnedCodex = pinnedCodex.map<PinnedCodexContext>((pinned) => ({
    ...(enrichedPinnedById.get(pinned.id) ?? pinned),
    withChildren: pinned.withChildren,
    children: pinned.children?.map(
      (child) => enrichedPinnedById.get(child.id) ?? child,
    ),
  }));
  if (codexBlocks?.selectedPinned) {
    mergedPinnedCodex = mergedPinnedCodex.filter(
      (entry) => entry.id !== codexBlocks.selectedPinned.id,
    );
  }
  const mergedPinnedIds = new Set(mergedPinnedCodex.map((entry) => entry.id));
  for (const id of manualDirectChildIds) mergedPinnedIds.add(id);
  if (codexBlocks?.selectedPinned) {
    mergedPinnedIds.add(codexBlocks.selectedPinned.id);
  }

  const relatedNotPinned =
    codexBlocks?.relatedMentioned.filter(
      (entry) =>
        !mergedPinnedIds.has(entry.id) && !excludedAutoIds.has(entry.id),
    ) ?? [];
  const detectedById = new Map(
    [
      ...aggregatedDetected
        .filter(
          (entry) =>
            !mergedPinnedIds.has(entry.id) && !excludedAutoIds.has(entry.id),
        )
        .flatMap((entry) => {
          const full = effectiveById.get(entry.id);
          return full ? [full] : [];
        }),
      ...currentMentionIndexEntries
        .filter(
          (entry) =>
            !mergedPinnedIds.has(entry.id) && !excludedAutoIds.has(entry.id),
        )
        .flatMap((entry) => {
          const full = effectiveById.get(entry.id);
          return full ? [full] : [];
        }),
    ].map((entry) => [entry.id, entry] as const),
  );
  const detectedNotPinned = stableSortById([...detectedById.values()]);
  const detectedIds = new Set(detectedNotPinned.map((entry) => entry.id));
  const relatedIdentityEntries = relatedNotPinned.filter(
    (entry) => !detectedIds.has(entry.id),
  );
  const alwaysNotDetected = stableSortById(
    globalAlwaysIndexEntries
      .filter(
        (entry) => !mergedPinnedIds.has(entry.id) && !detectedIds.has(entry.id),
      )
      .flatMap((entry) => {
        const full = effectiveById.get(entry.id);
        return full ? [full] : [];
      }),
  );
  const baseGlobalCodexEntries: CodexContext[] = [
    ...detectedNotPinned,
    ...alwaysNotDetected,
  ].map((entry) => {
    const aliases = parseAliases(entry.aliases);
    const resolved = resolvedContexts.resolvedById.get(entry.id);
    const summary = contextSummary(entry, resolved) ?? "";
    const phases = resolvedContexts.phasesByEntry.get(entry.id) ?? [];
    const activePhase = resolved?.activePhaseId
      ? phases.find((phase) => phase.id === resolved.activePhaseId)
      : undefined;
    return {
      id: entry.id,
      type: entry.type,
      name: entry.name,
      summary,
      contentFallback: summary.trim()
        ? undefined
        : extractPlainText(entry.content) || undefined,
      ...(aliases ? { aliases } : {}),
      ...(activePhase ? { phaseLabel: activePhase.label } : {}),
    };
  });
  const globalWithChildren = baseGlobalCodexEntries.map((context) => {
    const entry = effectiveById.get(context.id);
    if (!entry) return context;
    const childrenContext = buildChildrenCtxForEntry(
      entry,
      automaticChildEntries,
      l4Budget,
      allPinnedIds,
      resolvedContexts.resolvedById,
      AGENT_RUN_NOTIFY_ENABLED ? deps.injectionExposure : undefined,
      false,
      deps.retryUse,
    );
    return childrenContext ? { ...context, childrenContext } : context;
  });
  const globalCodexEntries = await enrichWithCustomDetails(
    globalWithChildren,
    detailReferenceEntries,
    resolvedContexts.resolvedById,
    deps,
  );
  const approvedCodexRanker = CHAT_APPROVED_CODEX_RANK_ENABLED
    ? await loadApprovedCodexRanker(
        request.workspaceIdentity?.workspaceKey,
        request.projectId,
        globalCodexEntries.slice(0, 64).map((entry) => entry.id),
      )
    : undefined;

  const mapBoardMarkdown = await deps.loadMapBoardMarkdown(
    request,
    mapIdentityEligibleIndexEntries,
    ...(deps.retryUse ? ([deps.retryUse] as const) : []),
  );
  let activeTabContent: BuildSystemPromptInput["activeTabContent"];
  try {
    if (visibleActiveTabCodexId) {
      const entry = effectiveById.get(visibleActiveTabCodexId);
      if (entry) {
        if (AGENT_RUN_NOTIFY_ENABLED && deps.injectionExposure) {
          deps.injectionExposure.activeTabId = entry.id;
        }
        activeTabContent = {
          type: "codex",
          title: entry.name,
          content:
            extractPlainText(entry.content) ||
            contextSummary(
              entry,
              resolvedContexts.resolvedById.get(entry.id),
            ) ||
            "",
        };
      }
    } else if (
      request.activeTab?.contentType === "snippet" &&
      !(
        request.scope.kind === "snippet" &&
        request.scope.snippetId === request.activeTab.nodeId
      )
    ) {
      const snippet = await deps.getSnippet(
        request.projectId,
        request.activeTab.nodeId,
      );
      if (snippet) {
        activeTabContent = {
          type: "snippet",
          title: snippet.title,
          content: readSnippetBody(snippet.content) || snippet.title,
        };
      } else {
        diagnostics.push({
          source: "active-tab",
          severity: "warning",
          code: "ACTIVE_TAB_SNIPPET_UNAVAILABLE",
          message:
            "The active snippet could not be loaded; continuing without it.",
        });
      }
    }
  } catch (cause) {
    diagnostics.push({
      source: "active-tab",
      severity: "warning",
      code: "ACTIVE_TAB_UNAVAILABLE",
      message: "The active tab could not be loaded; continuing without it.",
      cause,
    });
    activeTabContent = undefined;
  }
  let focusSubject: BuildSystemPromptInput["focusSubject"];
  let scopeAnchor: NonSceneScopeAnchor | null = null;
  if (request.scope.kind === "thread") {
    focusSubject = {
      kind: "thread",
      name: request.scope.title,
      body: aggregatedScene?.content ?? "",
    };
  } else if (codexBlocks?.selectedPinned) {
    focusSubject = { kind: "codex", entry: codexBlocks.selectedPinned };
    scopeAnchor = {
      kind: "codex",
      id: codexBlocks.selectedPinned.id,
      name: codexBlocks.selectedPinned.name,
    };
  } else if (snippetAnchor) {
    focusSubject = {
      kind: "snippet",
      name: snippetAnchor.title,
      body: readSnippetBody(snippetAnchor.content),
    };
    scopeAnchor = {
      kind: "snippet",
      id: snippetAnchor.id,
      title: snippetAnchor.title,
    };
  }

  if (deps.retryUse) {
    const { used } = deps.retryUse;
    if (codexBlocks) {
      for (const entry of [
        ...relatedIdentityEntries,
        ...codexBlocks.relationExpanded,
      ]) {
        used(codexBlocks.selectedPinned.id, `codex:${entry.id}`);
      }
    }
    if (activeTabContent?.type === "codex" && visibleActiveTabCodexId)
      used(visibleActiveTabCodexId, "L3");
  }
  return {
    promptInput: {
      approvedCodexRanker,
      scene:
        aggregatedScene && request.scope.kind !== "thread"
          ? aggregatedScene
          : { id: "", title: "", content: "" },
      project: project ?? undefined,
      codexEntries:
        globalCodexEntries.length > 0 ? globalCodexEntries : undefined,
      pinnedCodexEntries:
        mergedPinnedCodex.length > 0 ? mergedPinnedCodex : undefined,
      pinnedSnippets: pinnedSnippets.length > 0 ? pinnedSnippets : undefined,
      chapterOutlines: scopeOutlines.length > 0 ? scopeOutlines : undefined,
      mentionedScenes: mentionedScenes.length > 0 ? mentionedScenes : undefined,
      relationCodexEntries:
        relatedIdentityEntries.length > 0 ||
        codexBlocks?.relationExpanded.length
          ? [
              ...relatedIdentityEntries,
              ...(codexBlocks?.relationExpanded ?? []),
            ]
          : undefined,
      alwaysEntryIds: globalAlwaysIndexEntries
        .filter((entry) => !mergedPinnedIds.has(entry.id))
        .map((entry) => entry.id),
      contextTemporal,
      contextTemporalBySourceId,
      contextDecisions,
      sessionStableCodexIds: [...request.sessionStableCodexIds],
      sessionStableContextInitialized:
        request.sessionStableContextInitialized === true,
      focusSubject,
      activeTabContent,
      lang: project?.language ?? "ja",
      mapBoardMarkdown,
      mapBoardId:
        request.map.enabled && mapBoardMarkdown
          ? (request.map.boardId ?? request.map.activeBoardId ?? undefined)
          : undefined,
    },
    detectedEntries: detectedNotPinned,
    alwaysEntries: alwaysNotDetected,
    scopeAnchor,
    projectOutline: project?.outline ?? undefined,
    chapterOutlines: scopeOutlines,
    diagnostics,
  };
}

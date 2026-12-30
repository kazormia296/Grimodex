import type { AgentRunCheckpointCut } from "@/../electron/shared/agentRunCheckpointWire";
import type {
  BuildSystemPromptInput,
  CodexContext,
  SystemPromptResult,
} from "../contextBuilder";

type ExposureItem = Extract<
  AgentRunCheckpointCut,
  { kind: "injection" }
>["items"][number];

export interface AgentRunInjectionExposure {
  items: ExposureItem[];
  unrecorded: boolean;
}

type Basis = Pick<ExposureItem, "entryVersion" | "released"> & {
  appliedPhases: Array<{ phaseId: string; phaseVersion: number | undefined }>;
};
type BasisRow = { id: string; version: number; contextMode: string };
type ResolvedBasis = {
  contextMode: string;
  appliedPhaseIds: readonly string[];
};
type PhaseBasis = { id: string; version: number };

export interface InjectionExposureEvidence {
  basis: Map<string, Basis>;
  children: Map<string, string[]>;
  referenceDetails: Set<string>;
  focusChildren?: string[];
  activeTabId?: string;
  beatHasPov?: boolean;
  aggregateBeatHasPov?: boolean;
  mapHasCodex?: boolean;
  chronicleHasCodex?: boolean;
  read(
    entries: readonly BasisRow[],
    resolved: ReadonlyMap<string, ResolvedBasis>,
    phases: ReadonlyMap<string, readonly PhaseBasis[]>,
  ): void;
}

// 本文・指示・会話中の名前は、Codex からの構造化注入に数えない。
export const injectionExposureFields = {
  scene: "unrecorded",
  approvedCodexRanker: "none",
  tokenCountingMode: "none",
  contextRequestId: "none",
  contextTemporal: "none",
  contextTemporalBySourceId: "none",
  contextDecisions: "none",
  project: "none",
  storySoFar: "none",
  previousScene: "none",
  codexEntries: "items/unrecorded",
  pinnedCodexEntries: "items/unrecorded",
  commandInstruction: "none",
  contextWindow: "none",
  maxOutputTokens: "none",
  outputReservationTokens: "none",
  inputOverheadTokens: "none",
  deliveryMode: "none",
  conversationTokens: "none",
  excludeLayers: "none",
  conversationSummary: "none",
  pinnedSnippets: "none",
  pinnedStickies: "none",
  mapBoardMarkdown: "unrecorded",
  mapBoardId: "none",
  activeTabContent: "items/unrecorded",
  focusSubject: "items/unrecorded",
  pendingBeatsSection: "unrecorded",
  sceneLabels: "none",
  sceneForeshadow: "none",
  openForeshadows: "none",
  storyTimePreviousScene: "none",
  projectOutline: "none",
  chapterOutlines: "none",
  mentionedScenes: "none",
  lang: "none",
  agentMode: "none",
  showFigureAvailable: "none",
  showPageAvailable: "none",
  customChatInstruction: "none",
  sessionStableCodexIds: "none",
  sessionStableContextInitialized: "none",
  alwaysEntryIds: "none",
  noteEntries: "none",
  alwaysNoteIds: "none",
  relationCodexEntries: "unrecorded",
  intraContextRelations: "unrecorded",
  semanticRecall: "none",
  plotThreadScenes: "none",
  chronicleSnapshotText: "unrecorded",
  chatRecall: "none",
} satisfies Record<
  keyof BuildSystemPromptInput,
  "items/unrecorded" | "unrecorded" | "none"
>;

const MAX_ITEMS = 4096;
const MAX_PHASES = 512;

const validVersion = (value: number | undefined): value is number =>
  value !== undefined && Number.isSafeInteger(value) && value >= 0;

export interface InjectionPromptRender {
  input: BuildSystemPromptInput;
  result: SystemPromptResult;
}

export function collectInjectionExposure(
  evidence: InjectionExposureEvidence,
  lastRender: InjectionPromptRender | undefined,
): AgentRunInjectionExposure {
  if (!lastRender) return { items: [], unrecorded: true };

  const { input, result } = lastRender;
  const items = new Map<string, ExposureItem>();
  let unrecorded = false;
  const used = (layer: string) =>
    result.layers.some((part) => part.layer === layer && part.used > 0);
  const trimmed = (layer: string) => result.trimmedLayers?.includes(layer);

  function retain(entryId: string | undefined) {
    if (entryId !== undefined && items.has(entryId)) return;
    const basis =
      entryId === undefined ? undefined : evidence.basis.get(entryId);
    if (
      entryId === undefined ||
      !basis ||
      !validVersion(basis.entryVersion) ||
      items.size >= MAX_ITEMS
    ) {
      unrecorded = true;
      return;
    }
    const appliedPhases: ExposureItem["appliedPhases"][number][] = [];
    for (const { phaseId, phaseVersion } of basis.appliedPhases) {
      if (!validVersion(phaseVersion)) {
        unrecorded = true;
        return;
      }
      if (appliedPhases.length < MAX_PHASES) {
        appliedPhases.push({ phaseId, phaseVersion });
      } else {
        unrecorded = true;
      }
    }
    items.set(entryId, { ...basis, entryId, appliedPhases });
  }

  function retainChildren(
    entry: CodexContext,
    ids: readonly string[] | undefined,
  ) {
    if (!entry.childrenContext) return;
    if (!ids?.length) unrecorded = true;
    else for (const id of ids) retain(id);
  }

  const hasOtherNames = (entry: CodexContext) =>
    entry.relationVia ||
    (entry.customDetails?.length && evidence.referenceDetails.has(entry.id)) ||
    input.intraContextRelations?.some(
      (edge) => edge.fromId === entry.id || edge.toId === entry.id,
    );

  if (used("L4")) {
    if (!result.contextPlan) unrecorded = true;
    for (const { payload } of result.contextPlan?.items ?? []) {
      if (payload.kind === "map" && evidence.mapHasCodex) unrecorded = true;
      if (payload.kind !== "codex") continue;

      const { entry } = payload;
      if (!entry.relationVia || payload.includePinnedExtras) retain(entry.id);
      retainChildren(entry, evidence.children.get(entry.id));
      if (hasOtherNames(entry)) unrecorded = true;
    }
  }

  if (used("FOCUS")) {
    const focus = input.focusSubject;
    if (focus?.kind === "codex") {
      retain(focus.entry.id);
      if (trimmed("FOCUS")) unrecorded = true;
      else retainChildren(focus.entry, evidence.focusChildren);
      if (hasOtherNames(focus.entry)) unrecorded = true;
    } else if (
      focus?.kind === "thread" &&
      focus.body.trim() &&
      evidence.aggregateBeatHasPov
    ) {
      unrecorded = true;
    }
  }

  if (input.activeTabContent?.type === "codex") {
    if (trimmed("L3")) unrecorded = true;
    else if (used("L3")) retain(evidence.activeTabId);
  }

  if (
    used("L3") &&
    (input.scene.povName?.trim() ||
      input.scene.semanticLinks?.some(
        ({ entryName, text }) => entryName.trim() && text.trim(),
      ) ||
      (input.pendingBeatsSection?.trim() && evidence.beatHasPov) ||
      (input.scene.content && evidence.aggregateBeatHasPov))
  ) {
    unrecorded = true;
  }

  if (
    used("CHRONICLE") &&
    input.chronicleSnapshotText &&
    evidence.chronicleHasCodex
  ) {
    unrecorded = true;
  }

  return {
    items: [...items.values()].sort((a, b) =>
      a.entryId < b.entryId ? -1 : Number(a.entryId > b.entryId),
    ),
    unrecorded,
  };
}

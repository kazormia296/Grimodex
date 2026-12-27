/**
 * impact-review オーケストレーション（手動トリガ）。
 * 現在スナップショット ↔ baseline 差分 → stage-a 候補シーン絞り → impact_review effect 実行
 * → 完了時に baseline を現在へ更新。注釈は post_effect_annotations に入り Kouetsu が表示する。
 */

import { db } from "@/db/client";
import { unreadableSummaryMark } from "@/../electron/shared/summaryReadSafety";
import { treeNodes } from "@/db/schema";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { prosemirrorToText } from "@/lib/prosemirror";
import {
  runPostEffectMulti,
  type PostEffectRunCallbacks,
} from "@/features/post-effect/api";
import type {
  SqliteSourceRevisionGuard,
  StartPostEffectRunMultiRequest,
} from "@/features/post-effect/types";
import { resolveRoleSendOverride } from "@/features/chat/modelRouting";
import {
  computeInputHash,
  normalizeText,
  stableStringify,
} from "@/features/post-effect/canonicalize";
import { IMPACT_REVIEW_PROMPT_VERSION } from "@/features/post-effect/consistencyPayloadBuilder";
import { loadPostEffectPrompts } from "@/prompts/index";
import { getCurrentProjectLanguage } from "@/features/project/projectStore";
import { useAiSettingsStore } from "@/features/chat/store";
import {
  computeCodexDiff,
  summarizeChanges,
  computeChangeId,
  type CodexSnapshot,
  type ImpactChange,
} from "./diff";
import { buildCodexSnapshot, type CodexSnapshotResult } from "./snapshot";
import { getBaseline, saveBaseline } from "./baseline";
import { narrowCandidateScenes, type SceneCandidate } from "./narrowing";
import {
  listDetailOverridesByPhaseIds,
  listPhasesByEntry,
} from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import {
  readAiPhaseModeValue,
  resolveAiPhaseMode,
} from "@/features/codex/context/aiPhaseResolution";
import { resolveApplicablePhases } from "@/features/codex/context/resolveApplicablePhases";
import {
  filterImpactReferenceDetails,
  resolveVisibleImpactReferences,
} from "./impactReferenceVisibility";
import { canIncludeResolvedCodexContext } from "@/features/codex/context/codexVisibilityPolicy";
import {
  currentHasRestrictedPhases as resolveCurrentHasRestrictedPhases,
  effectiveRestrictedPhaseIds,
  evaluateImpactGate,
  impactDiffSnapshots,
  lacksDefinitionIds,
} from "./impactGate";

/** Rust の process_impact_review_scene が読む per-scene 差分ペイロード（契約固定）。 */
interface ImpactDiffPayload {
  change_id: string;
  entry_id: string;
  entry_name: string;
  entry_type: string;
  change_summary: string;
  changes: ImpactChange[];
}

export type ImpactReviewStatus =
  | "no-change" // baseline と差分なし
  | "no-candidates" // 差分はあるが影響候補シーン 0
  | "source-changed" // 候補確定後に入力が変化したため再実行が必要
  | "started"; // 実行開始（注釈は完了後に Kouetsu へ）

export interface ImpactReviewResult {
  status: ImpactReviewStatus;
  changeCount: number;
  changeSummary: string;
  candidateSceneCount: number;
  runId?: string;
  cleanup?: () => void;
}

const CANDIDATE_LIMIT = 30;
const IMPACT_SOURCE_CHANGED_MARKER = "IMPACT_SOURCE_CHANGED";
const BASELINE_CONTENT_HASH_SYMBOL = Symbol.for(
  "grimodex.impactReviewBaseline.contentHash",
);
type BaselineHashExpectation = string | null | undefined;

class ImpactReviewSourceChangedError extends Error {
  constructor() {
    super("Codex source changed before impact-review dispatch");
    this.name = "ImpactReviewSourceChangedError";
  }
}

function isImpactSourceChangedError(error: unknown): boolean {
  if (error instanceof ImpactReviewSourceChangedError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(IMPACT_SOURCE_CHANGED_MARKER);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortDetails(
  details: Array<{ name: string; value: string }>,
): Array<{ name: string; value: string }> {
  return [...details].sort(
    (a, b) => compareText(a.name, b.name) || compareText(a.value, b.value),
  );
}

/** Order-insensitive fingerprint of source values and rules that affect this run. */
function impactSourceFingerprint(source: CodexSnapshotResult): string {
  const snapshot = source.snapshot;
  return stableStringify({
    projectId: source.projectId,
    entryType: source.entryType,
    entryName: source.entryName,
    contextMode: source.contextMode,
    hasRestrictedPhases: source.hasRestrictedPhases,
    includedDetails: [...source.includedDetails].sort((a, b) =>
      compareText(a[0], b[0]),
    ),
    summaryUnreadable: source.summaryUnreadable,
    unreadablePhaseSummaryIds: [...source.unreadablePhaseSummaryIds].sort(
      compareText,
    ),
    snapshot: {
      ...snapshot,
      aliases: [...snapshot.aliases].sort(compareText),
      details: sortDetails(snapshot.details),
      phases: [...(snapshot.phases ?? [])]
        .map((phase) => ({
          ...phase,
          details: sortDetails(phase.details),
        }))
        .sort((a, b) => compareText(a.phaseId, b.phaseId)),
      allPhaseIds: [...(snapshot.allPhaseIds ?? [])].sort(compareText),
      restrictedPhaseIds: [...(snapshot.restrictedPhaseIds ?? [])].sort(
        compareText,
      ),
      visibleDeletedPhaseIds: [...(snapshot.visibleDeletedPhaseIds ?? [])].sort(
        compareText,
      ),
    },
  });
}

function changesForAi(
  changes: ImpactChange[],
  phaseSummaryIds: ReadonlyMap<ImpactChange, string>,
  built: CodexSnapshotResult,
  lang: string,
): ImpactChange[] {
  const mark = unreadableSummaryMark(lang);
  return changes.map((change) => {
    const phaseId = phaseSummaryIds.get(change);
    const unreadable =
      (change.field === "summary" && built.summaryUnreadable) ||
      (change.field === "phase_summary" &&
        phaseId !== undefined &&
        built.unreadablePhaseSummaryIds.has(phaseId));
    return unreadable
      ? { ...change, old: change.old && mark, new: change.new && mark }
      : change;
  });
}

async function payloadsForScenes(
  scenes: readonly { scene_id: string; scene_text: string }[],
  entryId: string,
  entryName: string,
  entryType: string,
  changeId: string,
  changes: ImpactChange[],
  phaseIdsByChange: ReadonlyMap<ImpactChange, string>,
  built: CodexSnapshotResult,
  lang: string,
): Promise<ImpactScenePayload[]> {
  const phases = await listPhasesByEntry(entryId);
  const detailOverrides = await listDetailOverridesByPhaseIds(
    phases.map((phase) => phase.id),
  );
  const detailOverridePhaseIds = new Map<string, Set<string>>();
  for (const override of detailOverrides) {
    if (override.value === undefined) continue;
    const definitions =
      detailOverridePhaseIds.get(override.phaseId) ?? new Set();
    definitions.add(override.definitionId);
    detailOverridePhaseIds.set(override.phaseId, definitions);
  }
  const state = usePhaseStore.getState();
  const mode = resolveAiPhaseMode(readAiPhaseModeValue(state));
  const existingPhaseIds = new Set(phases.map((phase) => phase.id));
  const positionedPhaseIds = new Set(
    phases
      .filter(
        (phase) =>
          phase.anchorNodeId !== null &&
          state.sceneTimeIndex.readingOrder.has(phase.anchorNodeId),
      )
      .map((phase) => phase.id),
  );
  return scenes.flatMap((scene) => {
    const applicablePhases =
      mode.kind === "resolved"
        ? resolveApplicablePhases({
            phases,
            index: state.sceneTimeIndex,
            mode: mode.mode,
            anchor: { kind: "scene", sceneId: scene.scene_id },
          }).applicablePhases
        : [];
    const applicableIds = new Set([
      ...applicablePhases.map((phase) => phase.id),
      ...(mode.kind === "resolved"
        ? phases
            .filter((phase) => phase.anchorNodeId === null)
            .map((phase) => phase.id)
        : []),
    ]);
    const sceneChanges = changesForAi(
      changes.filter((change) => {
        const phaseId = phaseIdsByChange.get(change);
        const isOverridden = (phase: (typeof applicablePhases)[number]) => {
          if (change.field === "summary" || change.field === "phase_summary") {
            return phase.summaryOverride != null;
          }
          if (change.field === "content" || change.field === "phase_content") {
            return phase.contentOverride != null;
          }
          const definitionId = [...built.includedDetails].find(
            ([, name]) => name === change.name,
          )?.[0];
          return (
            definitionId !== undefined &&
            (detailOverridePhaseIds.get(phase.id)?.has(definitionId) ?? false)
          );
        };
        if (phaseId === undefined) {
          return !applicablePhases.some(isOverridden);
        }
        if (!existingPhaseIds.has(phaseId)) return true;
        if (!positionedPhaseIds.has(phaseId)) return false;
        if (!applicableIds.has(phaseId)) return false;
        const phaseIndex = applicablePhases.findIndex(
          (phase) => phase.id === phaseId,
        );
        return !applicablePhases.slice(phaseIndex + 1).some(isOverridden);
      }),
      phaseIdsByChange,
      built,
      lang,
    );
    if (sceneChanges.length === 0) return [];
    const payload: ImpactDiffPayload = {
      change_id: changeId,
      entry_id: entryId,
      entry_name: entryName,
      entry_type: entryType,
      change_summary: summarizeChanges(sceneChanges),
      changes: sceneChanges,
    };
    return {
      ...scene,
      codex_payload_json: JSON.stringify(payload),
    };
  });
}

function baselineHashExpectation(
  baseline: CodexSnapshot | null,
): BaselineHashExpectation {
  if (baseline === null) return null;
  const value = Reflect.get(baseline, BASELINE_CONTENT_HASH_SYMBOL);
  return typeof value === "string" ? value : undefined;
}

async function persistBaseline(
  entryId: string,
  projectId: string,
  snapshot: CodexSnapshot,
  expectedContentHash: BaselineHashExpectation,
  sourceGuard?: SqliteSourceRevisionGuard,
): Promise<string> {
  return expectedContentHash === undefined
    ? saveBaseline(projectId, entryId, snapshot, undefined, sourceGuard)
    : saveBaseline(
        projectId,
        entryId,
        snapshot,
        expectedContentHash,
        sourceGuard,
      );
}

async function saveBaselineIfSourceCurrent(
  entryId: string,
  projectId: string,
  snapshot: CodexSnapshot,
  sourceFingerprint: string,
  expectedContentHash: BaselineHashExpectation,
): Promise<boolean> {
  const latest = await buildCodexSnapshot(entryId);
  if (!latest || impactSourceFingerprint(latest) !== sourceFingerprint) {
    return false;
  }
  await persistBaseline(entryId, projectId, snapshot, expectedContentHash);
  return true;
}

function emptyBaselineWithRestrictionMetadata(
  snapshot: CodexSnapshot,
  restrictedPhaseIds: string[],
): CodexSnapshot {
  return {
    name: "",
    aliases: [],
    summary: "",
    contentPlain: "",
    details: [],
    phases: [],
    visibilityProvenanceVersion: 1,
    allPhaseIds: snapshot.allPhaseIds ?? [],
    restrictedPhaseIds,
  };
}

/** 候補シーンの本文プレーンテキストを 1 クエリで一括取得する（sceneId → text）。 */
async function getScenePlainTexts(
  projectId: string,
  sceneIds: string[],
): Promise<{ texts: Map<string, string>; archivedSceneIds: Set<string> }> {
  const texts = new Map<string, string>();
  const archivedSceneIds = new Set<string>();
  if (sceneIds.length === 0) return { texts, archivedSceneIds };
  const rows = await db
    .select({ id: treeNodes.id, content: treeNodes.content })
    .from(treeNodes)
    .where(
      and(
        eq(treeNodes.projectId, projectId),
        eq(treeNodes.nodeType, "scene"),
        isNull(treeNodes.archivedAt),
        inArray(treeNodes.id, sceneIds),
      ),
    );
  for (const row of rows) {
    texts.set(row.id, prosemirrorToText(row.content ?? "{}"));
  }
  const missingSceneIds = sceneIds.filter((id) => !texts.has(id));
  if (missingSceneIds.length > 0) {
    const archivedRows = await db
      .select({ id: treeNodes.id })
      .from(treeNodes)
      .where(
        and(
          eq(treeNodes.projectId, projectId),
          eq(treeNodes.nodeType, "scene"),
          isNotNull(treeNodes.archivedAt),
          inArray(treeNodes.id, missingSceneIds),
        ),
      );
    for (const row of archivedRows) archivedSceneIds.add(row.id);
  }
  return { texts, archivedSceneIds };
}

interface ImpactSceneSource {
  scene_id: string;
  scene_text: string;
}

interface ImpactScenePayload extends ImpactSceneSource {
  codex_payload_json: string;
}

async function getCandidateSceneSources(
  projectId: string,
  candidates: SceneCandidate[],
): Promise<{ sources: ImpactSceneSource[]; archivedSceneIds: Set<string> }> {
  const { texts, archivedSceneIds } = await getScenePlainTexts(
    projectId,
    candidates.map((candidate) => candidate.sceneId),
  );
  const sources = candidates.flatMap((candidate) => {
    const sceneText = texts.get(candidate.sceneId) ?? "";
    return sceneText.trim() === ""
      ? []
      : [{ scene_id: candidate.sceneId, scene_text: sceneText }];
  });
  return { sources, archivedSceneIds };
}

function sameSceneSourceSet(
  expected: readonly ImpactScenePayload[],
  actual: readonly ImpactScenePayload[],
): boolean {
  if (expected.length !== actual.length) return false;
  const actualByScene = new Map(actual.map((scene) => [scene.scene_id, scene]));
  if (actualByScene.size !== actual.length) return false;
  return expected.every((scene) => {
    const current = actualByScene.get(scene.scene_id);
    return (
      current?.scene_text === scene.scene_text &&
      current.codex_payload_json === scene.codex_payload_json
    );
  });
}

function baselineIsCurrent(
  latest: CodexSnapshot | null,
  expectedFingerprint: string,
  expectedContentHash: BaselineHashExpectation,
): boolean {
  if (stableStringify(latest) !== expectedFingerprint) return false;
  return (
    expectedContentHash === undefined ||
    baselineHashExpectation(latest) === expectedContentHash
  );
}

function hasKnownPhaseMode(): boolean {
  return (
    resolveAiPhaseMode(readAiPhaseModeValue(usePhaseStore.getState())).kind ===
    "resolved"
  );
}

interface ImpactInputValidation {
  entryId: string;
  projectId: string;
  sourceFingerprint: string;
  baselineFingerprint: string;
  baselineExpectedContentHash: BaselineHashExpectation;
  queryText: string;
  mentionTerms: string[];
  referenceIds: readonly string[];
  visibleReferences: ReadonlySet<string>;
  expectedScenes: readonly ImpactScenePayload[];
  entryName: string;
  entryType: string;
  changeId: string;
  changes: ImpactChange[];
  phaseIdsByChange: ReadonlyMap<ImpactChange, string>;
  lang: string;
}

async function captureValidatedImpactInputs({
  entryId,
  projectId,
  sourceFingerprint,
  baselineFingerprint,
  baselineExpectedContentHash,
  queryText,
  mentionTerms,
  referenceIds,
  visibleReferences,
  expectedScenes,
  entryName,
  entryType,
  changeId,
  changes,
  phaseIdsByChange,
  lang,
}: ImpactInputValidation): Promise<SqliteSourceRevisionGuard | null> {
  // Capture the revision first. The backend (or guarded baseline write) rejects
  // any mutation that races the baseline/candidate/text reads below.
  const latest = await buildCodexSnapshot(entryId);
  if (
    !hasKnownPhaseMode() ||
    !latest ||
    impactSourceFingerprint(latest) !== sourceFingerprint ||
    !canIncludeResolvedCodexContext(latest.contextMode, "current-mention") ||
    latest.hasRestrictedPhases
  ) {
    return null;
  }

  const latestBaseline = await getBaseline(entryId);
  if (
    !baselineIsCurrent(
      latestBaseline,
      baselineFingerprint,
      baselineExpectedContentHash,
    )
  ) {
    return null;
  }

  const latestVisible = await resolveVisibleImpactReferences(
    projectId,
    referenceIds,
  );
  if (
    latestVisible.size !== visibleReferences.size ||
    [...latestVisible].some((id) => !visibleReferences.has(id))
  ) {
    return null;
  }

  const latestCandidates = await narrowCandidateScenes(
    projectId,
    entryId,
    queryText,
    mentionTerms,
    { limit: CANDIDATE_LIMIT },
  );
  const { sources: latestSceneSources } = await getCandidateSceneSources(
    projectId,
    latestCandidates,
  );
  const latestScenes = await payloadsForScenes(
    latestSceneSources,
    entryId,
    entryName,
    entryType,
    changeId,
    changes,
    phaseIdsByChange,
    latest,
    lang,
  );
  return hasKnownPhaseMode() && sameSceneSourceSet(expectedScenes, latestScenes)
    ? latest.sourceRevision
    : null;
}

/**
 * エントリの変更影響をレビューする。manual トリガ。
 * callbacks は runPostEffectMulti へ pass-through（onDone は baseline 更新でラップ）。
 */
export async function runImpactReview(
  entryId: string,
  callbacks: PostEffectRunCallbacks = {},
): Promise<ImpactReviewResult> {
  const built = await buildCodexSnapshot(entryId);
  if (!built) {
    return {
      status: "no-change",
      changeCount: 0,
      changeSummary: "",
      candidateSceneCount: 0,
    };
  }
  const {
    snapshot,
    projectId,
    entryType,
    entryName,
    contextMode,
    hasRestrictedPhases,
  } = built;
  const sourceFingerprint = impactSourceFingerprint(built);

  let baseline = await getBaseline(entryId);
  let baselineExpectedContentHash = baselineHashExpectation(baseline);
  const currentRestrictedPhaseIds = new Set(snapshot.restrictedPhaseIds ?? []);
  const currentHasRestrictedPhases = resolveCurrentHasRestrictedPhases(
    snapshot,
    hasRestrictedPhases,
  );

  // Persist only restriction metadata while preserving the last reviewed
  // values. This tombstone prevents a later phase deletion from reconstructing
  // hidden/suppressed content as an old -> empty AI diff.
  if (currentRestrictedPhaseIds.size > 0) {
    const previousRestrictedPhaseIds = new Set(
      baseline?.restrictedPhaseIds ?? [],
    );
    const hasNewRestriction = [...currentRestrictedPhaseIds].some(
      (phaseId) => !previousRestrictedPhaseIds.has(phaseId),
    );
    if (hasNewRestriction) {
      const restrictedPhaseIds = [
        ...new Set([
          ...previousRestrictedPhaseIds,
          ...currentRestrictedPhaseIds,
        ]),
      ].sort();
      baseline = baseline
        ? {
            ...baseline,
            allPhaseIds: snapshot.allPhaseIds ?? baseline.allPhaseIds,
            restrictedPhaseIds,
          }
        : emptyBaselineWithRestrictionMetadata(snapshot, restrictedPhaseIds);
      baselineExpectedContentHash = await persistBaseline(
        entryId,
        projectId,
        baseline,
        baselineExpectedContentHash,
      );
    }
  }
  const baselineFingerprint = stableStringify(baseline);

  const restrictedPhaseIds = effectiveRestrictedPhaseIds(baseline, snapshot);

  const { safeBaseline, safeSnapshot } = impactDiffSnapshots(
    baseline,
    snapshot,
    restrictedPhaseIds,
    built.includedDetails,
  );
  const localChanges = computeCodexDiff(safeBaseline, safeSnapshot);

  if (localChanges.length === 0) {
    // Once a restricted phase has been safely deleted, discard its redacted
    // baseline body and tombstone without involving an AI provider.
    if (
      (restrictedPhaseIds.size > 0 ||
        (baseline?.restrictedPhaseIds?.length ?? 0) > 0 ||
        (baseline?.visibleDeletedPhaseIds?.length ?? 0) > 0 ||
        lacksDefinitionIds(baseline)) &&
      evaluateImpactGate({
        contextMode,
        currentHasRestrictedPhases,
      }).reason === null
    ) {
      await saveBaselineIfSourceCurrent(
        entryId,
        projectId,
        snapshot,
        sourceFingerprint,
        baselineExpectedContentHash,
      );
    }
    return {
      status: "no-change",
      changeCount: 0,
      changeSummary: "",
      candidateSceneCount: 0,
    };
  }

  // Semantic links are an explicit relevance signal, not permission to expose
  // a hidden/suppressed Codex body to an AI provider. Do not advance the local
  // baseline here: if the author later exposes the entry, the pending change
  // should still be reviewed.
  // Restricted phases still fail closed for the whole run, even though visible changes are resolved per scene.
  const gate = evaluateImpactGate({ contextMode, currentHasRestrictedPhases });
  if (gate.reason !== null || !hasKnownPhaseMode()) {
    return {
      status: "no-candidates",
      changeCount: localChanges.length,
      changeSummary: summarizeChanges(localChanges),
      candidateSceneCount: 0,
    };
  }

  const filtered = await filterImpactReferenceDetails(
    projectId,
    safeBaseline,
    safeSnapshot,
  );
  const phaseSummaryIds = new Map<ImpactChange, string>();
  const changes = computeCodexDiff(
    filtered.baseline,
    filtered.current,
    phaseSummaryIds,
  );
  const changeSummary = summarizeChanges(changes);
  if (changes.length === 0) {
    return {
      status: "no-change",
      changeCount: 0,
      changeSummary,
      candidateSceneCount: 0,
    };
  }
  const changeId = computeChangeId(entryId, changes);

  // stage-a: dense クエリ（名前＋旧新値）＋ sparse 言及（名前＋別名）で候補シーン絞り
  const queryText = [entryName, ...changes.flatMap((c) => [c.old, c.new])]
    .filter((s) => s.trim() !== "")
    .join("。");
  const mentionTerms = [entryName, ...snapshot.aliases];
  const lang = getCurrentProjectLanguage();
  const validationContext = {
    entryId,
    projectId,
    sourceFingerprint,
    baselineFingerprint,
    baselineExpectedContentHash,
    queryText,
    mentionTerms,
    referenceIds: filtered.referenceIds,
    visibleReferences: filtered.visibleReferences,
    entryName,
    entryType,
    changeId,
    changes,
    phaseIdsByChange: phaseSummaryIds,
    lang,
  };
  const advanceBaselineIfInputsCurrent = async (
    expectedScenes: readonly ImpactScenePayload[],
  ): Promise<boolean> => {
    const sourceGuard = await captureValidatedImpactInputs({
      ...validationContext,
      expectedScenes,
    });
    if (!sourceGuard) return false;
    try {
      await persistBaseline(
        entryId,
        projectId,
        snapshot,
        baselineExpectedContentHash,
        sourceGuard,
      );
      return true;
    } catch (error) {
      if (isImpactSourceChangedError(error)) return false;
      throw error;
    }
  };
  const candidates = await narrowCandidateScenes(
    projectId,
    entryId,
    queryText,
    mentionTerms,
    { limit: CANDIDATE_LIMIT },
  );
  const excludedArchivedSceneIds = new Set(
    candidates.excludedArchivedSceneIds ?? [],
  );

  if (candidates.length === 0) {
    if (excludedArchivedSceneIds.size > 0) {
      return {
        status: "no-candidates",
        changeCount: changes.length,
        changeSummary,
        candidateSceneCount: 0,
      };
    }
    // Candidate membership is a source input too: a semantic mark can be added
    // without changing Codex values. Re-run it and make the baseline write use
    // the same SQLite revision as one atomic statement.
    const advanced = await advanceBaselineIfInputsCurrent([]);
    return {
      status: advanced ? "no-candidates" : "source-changed",
      changeCount: changes.length,
      changeSummary,
      candidateSceneCount: 0,
    };
  }

  const { sources: sceneSources, archivedSceneIds } =
    await getCandidateSceneSources(projectId, candidates);
  const scenes = await payloadsForScenes(
    sceneSources,
    entryId,
    entryName,
    entryType,
    changeId,
    changes,
    phaseSummaryIds,
    built,
    lang,
  );

  if (scenes.length === 0) {
    if (archivedSceneIds.size > 0 || excludedArchivedSceneIds.size > 0) {
      return {
        status: "no-candidates",
        changeCount: changes.length,
        changeSummary,
        candidateSceneCount: 0,
      };
    }
    const advanced = await advanceBaselineIfInputsCurrent([]);
    return {
      status: advanced ? "no-candidates" : "source-changed",
      changeCount: changes.length,
      changeSummary,
      candidateSceneCount: 0,
    };
  }

  const ov = resolveRoleSendOverride("post_effect_impact_review");
  const model = ov.model ?? useAiSettingsStore.getState().settings?.model ?? "";
  const systemPrompt = (await loadPostEffectPrompts(lang)).impactReviewSystem;

  const inputHash = await computeInputHash({
    promptVersion: IMPACT_REVIEW_PROMPT_VERSION,
    model,
    effectType: "impact_review",
    provider: ov.provider,
    endpointId: ov.endpointId,
    codex: scenes.map((scene) => scene.codex_payload_json),
    scene: scenes.map((s) => normalizeText(s.scene_text)).join("|"),
    scope: `impact:${entryId}:${changeId}`,
  });

  const request: StartPostEffectRunMultiRequest = {
    project_id: projectId,
    effect_type: "impact_review",
    scope_type: "project",
    scope_target_id: null,
    model,
    model_override: ov.model,
    provider_override: ov.provider,
    api_variant_override: ov.apiVariant,
    endpoint_id_override: ov.endpointId,
    prompt_version: IMPACT_REVIEW_PROMPT_VERSION,
    input_hash: inputHash,
    source_guard: built.sourceRevision,
    scenes,
    system_prompt: systemPrompt,
  };

  let runResult: { runId: string; cleanup: () => void };
  try {
    runResult = await runPostEffectMulti(request, {
      ...callbacks,
      beforeStart: async () => {
        await callbacks.beforeStart?.();
        const finalRevision = await captureValidatedImpactInputs({
          ...validationContext,
          expectedScenes: request.scenes,
        });
        if (!finalRevision) {
          throw new ImpactReviewSourceChangedError();
        }
        // Derived mention/index writes may legitimately finish while the run is
        // being prepared. Once the exact Codex and scene payload has been
        // revalidated, anchor the backend guard at this final coherent read.
        // Any write after it is rejected under BEGIN IMMEDIATE together with
        // cache lookup / run creation.
        request.source_guard = finalRevision;
      },
      onDone: async (e) => {
        // レビュー完了 → baseline を現在状態へ進める（次回は今回以降の差分を見る）。
        // 部分失敗 (summary あり = 一部シーンが未解析) では前進させない:
        // ここで進めると computeCodexDiff が次回 'no-change' になり、失敗した
        // シーンはこの変更について二度と再チェックされなくなる。据え置けば
        // 再実行で同じ差分が再チェックされる。
        // 除外候補がある run では baseline を据え置く。
        if (
          !e.summary &&
          !currentHasRestrictedPhases &&
          archivedSceneIds.size === 0 &&
          excludedArchivedSceneIds.size === 0
        ) {
          try {
            await advanceBaselineIfInputsCurrent(request.scenes);
          } catch {
            /* baseline 更新失敗は致命ではない */
          }
        }
        await callbacks.onDone?.(e);
      },
    });
  } catch (error) {
    if (isImpactSourceChangedError(error)) {
      return {
        status: "source-changed",
        changeCount: changes.length,
        changeSummary,
        candidateSceneCount: scenes.length,
      };
    }
    throw error;
  }

  const { runId, cleanup } = runResult;

  return {
    status: "started",
    changeCount: changes.length,
    changeSummary,
    candidateSceneCount: scenes.length,
    runId,
    cleanup,
  };
}

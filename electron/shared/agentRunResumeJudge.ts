import type { ResumeAnchor } from "./agentRunResumeAnchor.js";
import { resumeLatestHiddenIds } from "./agentRunResumeLatest.js";
import type { CodexEntryPhase } from "./readDomain/db/schema.js";
import {
  decideCodexAiVisibility,
  isUnknownPhaseOverride,
  type CodexResolutionState,
} from "./readDomain/features/codex/context/codexAiVisibility.js";
import { isCodexContextModeHiddenFromAi } from "./readDomain/features/codex/context/codexVisibilityPolicy.js";
import type { ResolvableCodexContextEntry } from "./readDomain/features/codex/context/resolvedCodexContext.js";
import type { SceneTimeIndex } from "./readDomain/features/codex/context/sceneTimeIndex.js";

export type ResumeExposureItem = {
  entryId: string;
  entryVersion: number;
  /**
   * released の項目だけ、判定で適用された Phase の全件（resolveCodexState の appliedPhaseIds）を入れる。
   * released でない項目は空の配列。
   * モードだけを公開に上書きして項目を解除した Phase など、要約・本文・詳細に寄与しない Phase も含める。
   * 解除を担った Phase が後で hidden になると、その解除が外れ、基本設定の内容を露出した回かどうかの判定が変わるため。
   */
  appliedPhases: readonly { phaseId: string; phaseVersion: number }[];
  /** 露出時に基本設定が hidden または不明で、Phase が解除していたか。 */
  released: boolean;
} & (
  | { source: "tool"; toolCallId: string }
  | { source: "injection"; toolCallId?: never }
);

export interface ResumeExposure extends ResumeAnchor {
  /** 注入の記録や Codex の結果の根拠が欠けていれば偽。 */
  complete: boolean;
  items: readonly ResumeExposureItem[];
  /** 書込みの引数を送る前に対象の可視を読み直す。 */
  updateTargetIds?: readonly string[];
}

export interface ResumeJudgeEntry extends ResolvableCodexContextEntry {
  version: number;
}

export interface ResumeJudgeNow {
  entries: readonly ResumeJudgeEntry[];
  phases: readonly CodexEntryPhase[];
  trashedHiddenEntryIds?: ReadonlySet<string>;
  sceneTimeIndex: SceneTimeIndex;
  resolutionMode: CodexResolutionState;
}

export type ResumeJudgement =
  | { kind: "continue" }
  | { kind: "strip"; toolCallIds: readonly string[] }
  | { kind: "blocked_hidden" }
  | { kind: "unverifiable" }
  | { kind: "unavailable" };

const isId = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const isNonnegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isNullableText = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

function isValidExposureItem(item: ResumeExposureItem): boolean {
  if (
    item == null ||
    typeof item !== "object" ||
    !isId(item.entryId) ||
    !isNonnegativeInteger(item.entryVersion) ||
    typeof item.released !== "boolean" ||
    !(
      (item.source === "tool" && isId(item.toolCallId)) ||
      (item.source === "injection" && item.toolCallId === undefined)
    ) ||
    !Array.isArray(item.appliedPhases)
  ) {
    return false;
  }
  for (const phase of item.appliedPhases) {
    if (!isId(phase?.phaseId) || !isNonnegativeInteger(phase.phaseVersion)) {
      return false;
    }
  }
  return true;
}

export function isValidResumePhase(phase: CodexEntryPhase): boolean {
  return (
    isId(phase?.id) &&
    isId(phase.entryId) &&
    (phase.anchorNodeId === null || isId(phase.anchorNodeId)) &&
    isNonnegativeInteger(phase.version) &&
    isNullableText(phase.contextModeOverride) &&
    isNullableText(phase.summaryOverride) &&
    isNullableText(phase.contentOverride) &&
    typeof phase.createdAt === "string"
  );
}

export function isValidSceneTimeIndex(index: SceneTimeIndex): boolean {
  if (
    !(index?.readingOrder instanceof Map) ||
    !(index.explicitStoryOrder instanceof Map) ||
    !(index.inheritedStoryOrder instanceof Map) ||
    !isNonnegativeInteger(index.liveSceneCount) ||
    !isNonnegativeInteger(index.scheduledSceneCount)
  ) {
    return false;
  }
  for (const [id, rank] of index.readingOrder) {
    if (!isId(id) || !isNonnegativeInteger(rank)) return false;
  }
  for (const order of [index.explicitStoryOrder, index.inheritedStoryOrder]) {
    for (const [id, key] of order) {
      if (!isId(id) || !isId(key)) return false;
    }
  }
  return true;
}

export function judgeResume(
  exposure: ResumeExposure | null | undefined,
  now: ResumeJudgeNow | { available: false },
): ResumeJudgement {
  try {
    if (now == null || typeof now !== "object") return { kind: "unverifiable" };
    if ("available" in now) {
      return { kind: now.available === false ? "unavailable" : "unverifiable" };
    }
    const { trashedHiddenEntryIds } = now;
    if (
      exposure?.complete !== true ||
      !Array.isArray(exposure.items) ||
      !isNullableText(exposure.anchorSceneId) ||
      !Array.isArray(now.entries) ||
      !Array.isArray(now.phases) ||
      (trashedHiddenEntryIds !== undefined &&
        !(trashedHiddenEntryIds instanceof Set))
    ) {
      return { kind: "unverifiable" };
    }
    for (const id of trashedHiddenEntryIds ?? []) {
      if (!isId(id)) return { kind: "unverifiable" };
    }
    const { items, updateTargetIds = [] } = exposure;
    if (!Array.isArray(updateTargetIds) || !updateTargetIds.every(isId))
      return { kind: "unverifiable" };
    for (const item of items) {
      if (!isValidExposureItem(item)) return { kind: "unverifiable" };
    }
    // 他の項目が「判定できない」でも、呼び手が markHidden できるように先に見る。
    if (
      items.some(({ entryId }) => trashedHiddenEntryIds?.has(entryId)) ||
      updateTargetIds.some((id) => trashedHiddenEntryIds?.has(id))
    ) {
      return { kind: "blocked_hidden" };
    }

    const entries = new Map<string, ResumeJudgeEntry>();
    for (const entry of now.entries) {
      if (
        !isId(entry?.id) ||
        entries.has(entry.id) ||
        !isNonnegativeInteger(entry.version) ||
        typeof entry.contextMode !== "string" ||
        typeof entry.content !== "string" ||
        !isNullableText(entry.summary)
      ) {
        return { kind: "unverifiable" };
      }
      entries.set(entry.id, entry);
    }

    const phases = new Map<string, CodexEntryPhase>();
    let hasOrphanPhase = false;
    for (const phase of now.phases) {
      if (!isValidResumePhase(phase) || phases.has(phase.id)) {
        return { kind: "unverifiable" };
      }
      phases.set(phase.id, phase);
      if (!entries.has(phase.entryId)) hasOrphanPhase = true;
    }

    if (items.length === 0 && updateTargetIds.length === 0) {
      return { kind: hasOrphanPhase ? "unverifiable" : "continue" };
    }

    const { sceneTimeIndex, resolutionMode } = now;
    if (!isValidSceneTimeIndex(sceneTimeIndex)) return { kind: "unverifiable" };
    if (
      resolutionMode?.kind !== "unresolved" &&
      (resolutionMode?.kind !== "resolved" ||
        !["reading", "story", "auto"].includes(resolutionMode.mode))
    ) {
      return { kind: "blocked_hidden" };
    }

    const visibility = decideCodexAiVisibility({
      entries: now.entries,
      phases: now.phases,
      sceneId: exposure.anchorSceneId,
      sceneTimeIndex,
      resolutionMode,
    });
    for (const id of updateTargetIds) {
      const entry = entries.get(id);
      if (
        visibility.hidden.has(id) ||
        (entry && isCodexContextModeHiddenFromAi(entry.contextMode))
      )
        return { kind: "blocked_hidden" };
    }
    const anchorUnresolvable =
      visibility.anchor.kind !== "scene" ||
      !sceneTimeIndex.readingOrder.has(visibility.anchor.sceneId);

    const toolCallIds = new Set<string>();
    const strip = new Set<string>();
    for (const item of items) {
      if (item.source === "tool") toolCallIds.add(item.toolCallId);
      const entry = entries.get(item.entryId);
      if (
        (entry !== undefined &&
          item.released === false &&
          isCodexContextModeHiddenFromAi(entry.contextMode)) ||
        visibility.hidden.has(item.entryId)
      ) {
        return { kind: "blocked_hidden" };
      }
      if (entry !== undefined && !visibility.texts.has(entry.id)) {
        return { kind: "unverifiable" };
      }

      let phaseChanged = false;
      // hidden の段階は可視性判定から飛ばされるため、露出時の段階を別に照合する。
      for (const { phaseId, phaseVersion } of item.appliedPhases) {
        const phase = phases.get(phaseId);
        if (phase === undefined) {
          phaseChanged = true;
          continue;
        }
        if (phase.entryId !== item.entryId) return { kind: "unverifiable" };
        if (
          phase.contextModeOverride === "hidden" ||
          isUnknownPhaseOverride(phase.contextModeOverride)
        ) {
          return { kind: "blocked_hidden" };
        }
        if (phase.anchorNodeId === null || phase.version !== phaseVersion) {
          phaseChanged = true;
        }
      }

      if (
        item.source === "tool" &&
        (entry?.version !== item.entryVersion ||
          phaseChanged ||
          anchorUnresolvable)
      ) {
        strip.add(item.toolCallId);
      }
    }

    if (
      hasOrphanPhase ||
      updateTargetIds.some((id) => !visibility.texts.has(id))
    )
      return { kind: "unverifiable" };
    if (exposure.checkLatest && resolutionMode.kind === "resolved") {
      const ids = new Set([
        ...items.map((item) => item.entryId),
        ...updateTargetIds,
      ]);
      const hidden = resumeLatestHiddenIds(
        now.entries.filter((entry) => ids.has(entry.id)),
        now.phases,
        sceneTimeIndex,
        resolutionMode.mode,
      );
      if (hidden.size) return { kind: "blocked_hidden" };
    }
    if (strip.size > 0) {
      return {
        kind: "strip",
        toolCallIds: [...toolCallIds].filter((id) => strip.has(id)),
      };
    }
    return { kind: "continue" };
  } catch {
    return { kind: "unverifiable" };
  }
}

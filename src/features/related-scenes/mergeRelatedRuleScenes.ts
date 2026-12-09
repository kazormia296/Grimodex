import {
  RELATED_RULE_SCENE_LIMITS,
  type RelatedRuleScene,
} from "@/../electron/shared/relatedScenesSearchWire";
import {
  computeSceneTimeIndex,
  type PhaseResolutionMode,
} from "@/features/codex/phaseResolver";
import type { TreeNodeData } from "@/features/tree/types";
import { RELATED_SCENES_MAX } from "./relatedScenesConfig";
import { isRelatedPastScene } from "./selectRelatedScenes";

export function relatedRuleSceneEligibility(
  nodes: TreeNodeData[],
  mode: PhaseResolutionMode,
  currentSceneId: string,
) {
  const order = computeSceneTimeIndex(nodes, mode);
  const current = order.get(currentSceneId);
  return ({ sceneId }: { sceneId: string }) =>
    current !== undefined && isRelatedPastScene(order, current, sceneId);
}

export function mergeRelatedRuleScenes<T extends { sceneId: string }>(
  rows: readonly T[],
  candidates: readonly RelatedRuleScene[] = [],
) {
  if (candidates.length === 0) return { rows, ruleRows: [] };
  const seen = new Set(rows.map(({ sceneId }) => sceneId));
  const ruleRows: RelatedRuleScene[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.sceneId)) continue;
    seen.add(candidate.sceneId);
    ruleRows.push(candidate);
    if (ruleRows.length === RELATED_RULE_SCENE_LIMITS.count) break;
  }
  return {
    rows: ruleRows.length
      ? rows.slice(0, RELATED_SCENES_MAX - ruleRows.length)
      : rows,
    ruleRows,
  };
}

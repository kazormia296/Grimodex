import type { TreeNodeData } from "@/features/tree/types";
import { usePhaseStore } from "./phaseStore";

/** @internal 年表の記録用の印。Phase の追加も参照の変化で検出し、判定には使わない。 */
export function readScenePhase() {
  const state = usePhaseStore.getState();
  return {
    projectEpoch: state.projectEpoch,
    phasesByEntry: state.phasesByEntry,
    sceneTimeIndex: state.sceneTimeIndex,
    resolutionMode: state.resolutionMode,
    projectResolutionModeMissing: state.projectResolutionModeMissing,
  };
}

/** Update Codex phase ordering without exposing the concrete phase store. */
export function recomputeCodexSceneOrder(nodes: readonly TreeNodeData[]): void {
  usePhaseStore.getState().recomputeSceneOrder([...nodes]);
}

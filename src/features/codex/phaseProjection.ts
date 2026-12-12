import type { TreeNodeData } from "@/features/tree/types";
import { usePhaseStore } from "./phaseStore";

/** @internal ツリーと同じ時点の、可視性の判定に使う値だけを取り出す。 */
export function readScenePhase() {
  const state = usePhaseStore.getState();
  return {
    projectEpoch: state.projectEpoch,
    sceneTimeIndex: state.sceneTimeIndex,
    resolutionMode: state.resolutionMode,
    projectResolutionModeMissing: state.projectResolutionModeMissing,
  };
}

/** Update Codex phase ordering without exposing the concrete phase store. */
export function recomputeCodexSceneOrder(nodes: readonly TreeNodeData[]): void {
  usePhaseStore.getState().recomputeSceneOrder([...nodes]);
}

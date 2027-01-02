import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useCodexStructureExtractionStore } from "./codexStructureExtractionStore";

/**
 * いまの作業場が、確認画面の内容を作った作業場か。
 * 切り替えの途中（作業場が無い間）と、別の作業場・開き直しの後は false。
 */
export function isCurrentReviewWorkspace(review: {
  readonly workspacePath: string | null;
  readonly openRevision: number | null;
}): boolean {
  const current = getCurrentWorkspaceIdentity();
  return (
    current !== null &&
    current.path === review.workspacePath &&
    current.openRevision === review.openRevision
  );
}

/** 規則を押した時の作業場と、確認画面の作品・解析の両方を固定する。 */
export function captureRuleWorkspace(projectId: string) {
  const shown = useCodexStructureExtractionStore.getState().projection;
  if (
    !shown ||
    shown.projectId !== projectId ||
    !isCurrentReviewWorkspace(shown)
  ) {
    return null;
  }
  const pressed = captureWorkspaceWriteScope(projectId);
  return () => {
    const now = useCodexStructureExtractionStore.getState().projection;
    return (
      pressed.isCurrent() &&
      now?.projectId === projectId &&
      now.runId === shown.runId &&
      isCurrentReviewWorkspace(now)
    );
  };
}

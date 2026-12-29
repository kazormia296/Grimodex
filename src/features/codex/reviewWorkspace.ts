import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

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

import type { ImeWorkspaceIdentity } from "@/features/ime/workspaceScope";

export function computeProjectLoaded(input: {
  readonly turnWorkspaceIdentity: ImeWorkspaceIdentity | null;
  readonly isWorkspaceCurrent: (identity: ImeWorkspaceIdentity) => boolean;
  readonly publishedProjectId: string | null;
  readonly turnProjectId: string;
}): boolean {
  // 切替中は前の作品の確定情報が残るため、作品 ID が一致しても作業場が違えば false にする。
  return (
    input.turnWorkspaceIdentity !== null &&
    input.isWorkspaceCurrent(input.turnWorkspaceIdentity) &&
    input.publishedProjectId !== null &&
    input.publishedProjectId === input.turnProjectId
  );
}

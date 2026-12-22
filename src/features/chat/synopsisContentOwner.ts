import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
  type WorkspaceIdentity,
} from "@/runtime/workspaceIdentity";

export interface SynopsisContentOwner {
  readonly projectId: string;
  readonly workspace: WorkspaceIdentity | null;
}

export function captureSynopsisOwner(projectId: string): SynopsisContentOwner {
  return { projectId, workspace: getCurrentWorkspaceIdentity() };
}

export function isCurrentSynopsisOwner({
  projectId,
  workspace,
}: SynopsisContentOwner) {
  return (
    workspace !== null &&
    isCurrentWorkspaceIdentity(workspace) &&
    getLoadedProjectId() === projectId
  );
}

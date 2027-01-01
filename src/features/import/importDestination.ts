import {
  getCurrentProjectId,
  getCurrentProjectLanguage,
} from "@/features/project/projectStore";
import {
  getCurrentWorkspaceIdentity,
  isSameWorkspaceIdentity,
  type WorkspaceIdentity,
} from "@/runtime/workspaceIdentity";

export interface ImportDestination {
  readonly projectId: string;
  readonly language: string;
  readonly workspace: WorkspaceIdentity | null;
}

export class ImportDestinationChangedError extends Error {
  override name = "ImportDestinationChangedError";
}

export function captureImportDestination(): ImportDestination {
  return {
    projectId: getCurrentProjectId(),
    language: getCurrentProjectLanguage(),
    workspace: getCurrentWorkspaceIdentity(),
  };
}

export function assertImportWorkspaceCurrent(
  destination: ImportDestination,
): void {
  if (!isSameWorkspaceIdentity(destination.workspace)) {
    throw new ImportDestinationChangedError();
  }
}

export function assertImportDestinationCurrent(
  destination: ImportDestination,
): void {
  assertImportWorkspaceCurrent(destination);
  if (getCurrentProjectId() !== destination.projectId) {
    throw new ImportDestinationChangedError();
  }
}

/** 1 件の失敗として続行する前に、切替による中断を区別する。 */
export function rethrowIfDestinationChanged(
  destination: ImportDestination,
  error: unknown,
): void {
  if (error instanceof ImportDestinationChangedError) throw error;
  assertImportDestinationCurrent(destination);
}

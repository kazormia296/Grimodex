import type { TFunction } from "i18next";
import {
  getCurrentProjectId,
  getCurrentProjectLanguage,
  useProjectStore,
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
  /** 止めた時に見せる作品名。取り込みが作品名を変えた時だけ合わせる。 */
  title?: string;
}

export class ImportDestinationChangedError extends Error {
  override name = "ImportDestinationChangedError";
}

/** 新しい作品は切り替わらなかったので、取り込みを始めていない。 */
export class ImportProjectNotOpenedError extends Error {
  override name = "ImportProjectNotOpenedError";
  constructor(readonly title: string) {
    super("The created project did not become the current project");
  }
}

export function captureImportDestination(
  createdTitle?: string,
): ImportDestination {
  const projectId = getCurrentProjectId();
  return {
    projectId,
    language: getCurrentProjectLanguage(),
    workspace: getCurrentWorkspaceIdentity(),
    title:
      createdTitle ??
      useProjectStore.getState().projects.find((p) => p.id === projectId)
        ?.title,
  };
}

/** 切替で止めた時の、取り込んだ分の行き先の説明。ほかの失敗は null。 */
export function importStoppedMessage(
  t: TFunction,
  error: unknown,
  destination: ImportDestination,
): string | null {
  return error instanceof ImportDestinationChangedError && destination.title
    ? t("import.stoppedBySwitch", { title: destination.title })
    : null;
}

export function importPrepareFailedMessage(
  t: TFunction,
  error: unknown,
): string {
  return error instanceof ImportProjectNotOpenedError
    ? t("import.createdNotOpened", { title: error.title })
    : t("project.create.failed");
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

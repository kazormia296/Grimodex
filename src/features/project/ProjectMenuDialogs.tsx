import { lazy, Suspense, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useProjectStore, useCurrentProjectId } from "./projectStore";
import { listProjects } from "./api";
import { useWorkspaceStore } from "@/features/workspace/store";
import { isLicenseRestrictedError } from "@/features/license/gate";
import { ResponsiveAlertDialog } from "@/components/ui/responsive-alert-dialog";
import { DialogFooter } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useWorkspaceViewportProfile } from "@/runtime/workspaceViewportContext";
import type { ProjectMenuState } from "./ProjectMenu";

// 作成ダイアログのフォームは、初めて開くときに読み込む。統合メニューは
// ヘッダーに常に描かれるので、静的に import すると起動時に読む JS に入る。
const CreateProjectDialog = lazy(() =>
  import("./CreateProjectDialog").then((module) => ({
    default: module.CreateProjectDialog,
  })),
);

interface ProjectMenuDialogsProps {
  state: ProjectMenuState;
  /** 削除の確認を閉じたときに focus を戻す先（統合メニューのトリガー）。 */
  restoreFocusRef: RefObject<HTMLElement | null>;
}

/** 統合メニューから開く、プロジェクトの作成ダイアログと削除の確認ダイアログ。 */
export function ProjectMenuDialogs({
  state,
  restoreFocusRef,
}: ProjectMenuDialogsProps) {
  const { t } = useTranslation();
  const currentProjectId = useCurrentProjectId();
  const projects = useProjectStore((s) => s.projects);
  const createNewProject = useProjectStore((s) => s.createNewProject);
  const deleteProjectById = useProjectStore((s) => s.deleteProjectById);
  const phoneWorkspace = useWorkspaceViewportProfile() === "phone";
  const { createOpen, closeCreate, pendingDeleteId, cancelDelete } = state;
  // 作成ダイアログは初めて開くときに読み込んで mount し、以後は閉じる動きの
  // ために残す。
  const [createMounted, setCreateMounted] = useState(createOpen);
  if (createOpen && !createMounted) setCreateMounted(true);

  async function handleCreate(data: {
    title: string;
    genre: string;
    language: string;
    timelapseEnabled: boolean;
    seedFromProjectId?: string;
    seedTypeSlugs: string[];
    sceneScopeMainLine: boolean;
  }) {
    try {
      await createNewProject({
        title: data.title,
        genre: data.genre || undefined,
        language: data.language || undefined,
        timelapseEnabled: data.timelapseEnabled,
        seedFromProjectId: data.seedFromProjectId,
        seedTypeSlugs: data.seedTypeSlugs,
        sceneScopeMainLine: data.sceneScopeMainLine,
      });
      toast.success(t("project.create.success"));
    } catch (e) {
      // ライセンス制限の拒否は gate 側が理由 toast を表示済み。
      // 「失敗しました」を重ねると編集ロックを障害と誤認させるため出さない。
      if (!isLicenseRestrictedError(e)) {
        toast.error(t("project.create.failed"));
      }
      throw new Error("create failed", { cause: e });
    }
  }

  async function handleConfirmDelete() {
    if (!pendingDeleteId) return;
    const id = pendingDeleteId;
    const title = projects.find((project) => project.id === id)?.title ?? "";
    const workspace = useWorkspaceStore.getState().activeWorkspacePath;
    cancelDelete();
    try {
      await deleteProjectById(id);
      toast.success(t("project.delete.success"));
    } catch (e) {
      toast.error(await deleteFailureMessage(e, id, title, workspace));
    }
  }

  async function deleteFailureMessage(
    error: unknown,
    id: string,
    title: string,
    workspace: string | null,
  ) {
    const reason = error instanceof Error ? error.message : String(error);
    if (/last project/i.test(reason)) return t("project.delete.lastProject");
    // 作品で処理や保守が動いていて、内部の削除が断った場合。何も消えていない。
    if (/NEX_PROJECT_DESTRUCTIVE_BUSY|deletion is not admitted/.test(reason)) {
      return t("project.delete.failedKeptBusy", { title });
    }
    // 削除が確定した後の手順で失敗することもある。「残っています」は、
    // 同じ workspace の一覧を読み直して確かめられた時だけ出す。
    const remains = await listProjects().then(
      (rows) =>
        useWorkspaceStore.getState().activeWorkspacePath === workspace &&
        rows.some((project) => project.id === id),
      () => false,
    );
    return remains
      ? t("project.delete.failedKept", { title })
      : t("project.delete.failed");
  }

  return (
    <>
      {createMounted && (
        <Suspense fallback={null}>
          <CreateProjectDialog
            open={createOpen}
            onClose={closeCreate}
            projects={projects}
            defaultSourceProjectId={currentProjectId}
            onCreate={handleCreate}
          />
        </Suspense>
      )}

      <ResponsiveAlertDialog
        open={pendingDeleteId !== null}
        data-blocking-confirm="data-delete"
        onClose={cancelDelete}
        title={t("project.delete.confirmTitle")}
        description={t("project.delete.confirmBody", {
          title:
            projects.find((project) => project.id === pendingDeleteId)?.title ??
            "",
        })}
        className="max-w-sm"
        testId="project-delete-confirm"
        restoreFocusRef={restoreFocusRef}
      >
        <DialogFooter className={cn(phoneWorkspace && "grid grid-cols-1")}>
          <button
            type="button"
            onClick={cancelDelete}
            className={cn(
              "rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:bg-accent",
              phoneWorkspace && "min-h-11 w-full",
            )}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            data-testid="project-delete-confirm-btn"
            onClick={() => void handleConfirmDelete()}
            className={cn(
              "rounded-md bg-destructive px-3 py-1.5 text-sm text-destructive-foreground",
              phoneWorkspace && "min-h-11 w-full",
            )}
          >
            {t("common.deleteConfirm")}
          </button>
        </DialogFooter>
      </ResponsiveAlertDialog>
    </>
  );
}

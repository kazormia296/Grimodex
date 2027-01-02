import { useEffect } from "react";
import { isPanelWindow } from "@/features/layout/multiwindow/panelWindow";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { listen } from "@/lib/tauri";
import {
  useReindexProgressStore,
  type ReindexProgressPayload,
} from "./reindexProgressStore";

const EVENT_NAME = "semantic:reindex_progress";

/**
 * Rust 側 `semantic_reindex_all` が emit する progress event を購読し、
 * メイン窓は進捗表示を、別窓の検索パネルは再取得だけを担当する。
 *
 * Tauri 未起動環境 (browser-mock) では listen は CustomEvent fallback に
 * 落ちるが、本機能は実機でしか走らせないので問題ない。
 */
export function useReindexProgressListener(
  target: "main" | "panel-search" = "main",
): void {
  useEffect(() => {
    const panel = target === "panel-search";
    if (isPanelWindow() !== panel) return;

    let unlisten: (() => void) | null = null;
    let resume: (() => void) | undefined;
    let lastPanelRunId: string | undefined;
    let cancelled = false;
    listen<ReindexProgressPayload>(EVENT_NAME, (payload) => {
      // payload が undefined になる経路 (custom event の detail 不在) は
      // 安全に無視する。
      if (cancelled || !payload || (panel && !payload.done)) return;
      const progress = useReindexProgressStore.getState();
      const {
        activeWorkspacePath: currentWorkspaceKey,
        workspaceOpenRevision: currentWorkspaceOpenRevision,
        workspaceSwitchInProgress,
        workspaceHydrated,
      } = useWorkspaceStore.getState();
      const currentProjectId = useProjectStore.getState().currentProjectId;
      if (!currentWorkspaceKey || !currentProjectId) return;
      if (panel) {
        if (
          payload.projectId !== currentProjectId ||
          !payload.runId ||
          payload.runId === lastPanelRunId
        )
          return;
        lastPanelRunId = payload.runId;
        resume?.();
        // 切替を取り消して元の作品に戻ったときだけ、保留した更新を反映する。
        if (workspaceSwitchInProgress || !workspaceHydrated) {
          resume = useWorkspaceStore.subscribe((workspace) => {
            if (
              workspace.workspaceSwitchInProgress ||
              !workspace.workspaceHydrated
            )
              return;
            resume?.();
            resume = undefined;
            if (
              !cancelled &&
              workspace.activeWorkspacePath === currentWorkspaceKey &&
              workspace.workspaceOpenRevision ===
                currentWorkspaceOpenRevision &&
              useProjectStore.getState().currentProjectId === currentProjectId
            )
              progress.notifyPanelIndexChanged();
          });
        } else {
          progress.notifyPanelIndexChanged();
        }
        return;
      }
      if (workspaceSwitchInProgress || !workspaceHydrated) return;
      const legacy = payload.projectId == null && payload.runId == null;
      // A legacy payload has neither project nor run identity. Once project or
      // workspace switching exists, accepting it can complete an unrelated new
      // run. Modern Tauri and Electron both emit the discriminators; older
      // backends retain invoke completion but intentionally get no progress UI.
      if (legacy) return;
      if (
        progress.activeWorkspaceKey !== currentWorkspaceKey ||
        progress.activeWorkspaceOpenRevision !== currentWorkspaceOpenRevision ||
        progress.activeProjectId !== currentProjectId ||
        progress.activeRunId == null
      ) {
        return;
      }
      if (payload.projectId != null && payload.projectId !== currentProjectId) {
        return;
      }
      if (payload.runId != null && payload.runId !== progress.activeRunId) {
        return;
      }
      // 途中まで確定して中断・失敗した終了通知を成功として表示しない。
      if (payload.done && payload.sceneIndex < payload.totalScenes) return;
      progress.setProgress(payload);
    }).then((stop) => {
      if (cancelled) {
        stop();
      } else {
        unlisten = stop;
      }
    });
    return () => {
      cancelled = true;
      resume?.();
      if (unlisten) unlisten();
    };
  }, [target]);
}

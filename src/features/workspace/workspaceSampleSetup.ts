import { invoke } from "@/lib/tauri";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { ensureProjectActive } from "@/application/project/workspaceProjectCommands";
import { notifySampleSetupFailure } from "./workspaceOpenRequest";
import type { WorkspaceState } from "./workspaceState";

/** サンプル作業場を作って開く。失敗の知らせは開き直しの案内と重ねない。 */
export function createSampleSetupHandler(
  get: () => WorkspaceState,
  set: (partial: Partial<WorkspaceState>) => void,
): WorkspaceState["seedAndOpenSample"] {
  return async (language: string, aiPolicy: string): Promise<void> => {
    let handledByOpen = false;
    try {
      set({ error: null });
      const previousSamplePath = get().globalSettings?.sampleWorkspacePath;
      const result = await invoke<{ path: string; projectId: string }>(
        "seed_sample_workspace",
        { language, aiPolicy },
      );
      // Each restart publishes a new immutable sample generation so a live DB
      // or external MCP reader is never unlinked. Replace the previous sample's
      // trust entry instead of accumulating one entry per tutorial restart.
      const currentTrusted = get().globalSettings?.trustedWorkspaces ?? [];
      const nextTrusted = currentTrusted.filter(
        (path) => path !== previousSamplePath && path !== result.path,
      );
      nextTrusted.push(result.path);
      if (
        nextTrusted.length !== currentTrusted.length ||
        nextTrusted.some((path, index) => path !== currentTrusted[index])
      ) {
        await get().updateGlobalSettings({
          trustedWorkspaces: nextTrusted,
        });
      }
      const openOutcome = await get().openWorkspace(result.path);
      if (openOutcome === "failed") return;
      if (openOutcome !== "opened") {
        handledByOpen = true;
        throw new Error(`Tutorial workspace open ${openOutcome}`);
      }
      if (!(await ensureProjectActive(result.projectId))) {
        throw new Error("Tutorial project did not become active");
      }
      set({ showSampleTour: true });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      debugLog.error(
        "workspaceStore",
        "sample tutorial setup failed",
        errorDetail(e),
      );
      const { view } = get();
      // 切替処理の案内と初回画面のエラー欄には重ねて出さない。
      if (!handledByOpen && (view === "editor" || view === "welcome")) {
        notifySampleSetupFailure();
        if (view === "welcome") return;
      }
      set({ error: message });
    }
  };
}

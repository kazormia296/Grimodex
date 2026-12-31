import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import type { QuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { captureNarrativeExtractionWorkspaceBinding } from "@/application/narrative-extraction/nativeApi";
import {
  advanceProjectLoadGeneration,
  getCurrentProjectId,
  getLoadedProjectId,
  subscribeCurrentProjectChange,
} from "@/application/project/currentProjectAuthority";
import { isUnsettledSaveError } from "@/lib/tauri";
import { cancelWorkspaceScopedSchedules } from "@/application/workspace/workspaceScheduleQuiescence";
import { clearRetainedEditorRecoveryDraftsForScopeChange } from "@/features/editor/editorSaveRegistry";
import { useTabStore } from "@/features/editor/tabStore";
import { LAST_ACTIVE_PROJECT_KEY } from "@/features/project/projectStore";
import {
  beginWorkspaceSwitch,
  endWorkspaceSwitch,
  invalidateWorkspaceBindingForLifecycle,
} from "@/features/timelapse/recorder";
import { acquireQuiescenceLeaseAfterTimelapseGenesis } from "@/features/timelapse/genesisQuiescence";
import { useWorkspaceStore } from "@/features/workspace/store";
import type { WorkspaceRestoreOutcome } from "@/../electron/shared/workspaceRestoreOutcome";
import { isPanelWindowsStillOpenError } from "@/../electron/shared/panelWorkspaceSwitchError";
import {
  applyWorkspaceLifecycleUnchangedProof,
  cancelExplicitWorkspaceHydration,
  captureSaveRefusalScope,
} from "@/features/workspace/workspaceLifecycleProjection";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { getSetting } from "./api";
import { restoreBackup } from "./backupApi";

/**
 * Rust reports this only after the replacement image was committed but the
 * replacement session could not be reopened. The renderer must be treated as
 * terminal in that state just as it is after a successful restore.
 */
export const RESTORE_SESSION_LOST = "RESTORE_SESSION_LOST";
export const RESTORE_SESSION_MARKER_FINALIZE_FAILED =
  "RESTORE_SESSION_MARKER_FINALIZE_FAILED";
export const RESTORE_FORENSIC_RECOVERY_REQUIRED =
  "RESTORE_FORENSIC_RECOVERY_REQUIRED";
/** Native rejected this request before it acquired the lifecycle transition. */
export const RESTORE_NOT_ADMITTED = "NEX_WORKSPACE_RESTORE_NOT_ADMITTED";
/** Native proved that the exact previous LiveBinding survived this Restore. */
export const RESTORE_UNCHANGED = "NEX_WORKSPACE_RESTORE_UNCHANGED";

/** Native's reason when it refused because another app holds the workspace. */
export const RESTORE_DATABASE_IN_USE_REASON = "restore-database-in-use";

export function isRestoreRefusedInUse(error: unknown): boolean {
  return String(error).includes(RESTORE_DATABASE_IN_USE_REASON);
}

/** Errors that leave Native replaced or unpublished must tear down the UI. */
export function isTerminalRestoreError(error: unknown): boolean {
  const message = String(error);
  return (
    message.includes(RESTORE_SESSION_LOST) ||
    message.includes(RESTORE_SESSION_MARKER_FINALIZE_FAILED) ||
    message.includes(RESTORE_FORENSIC_RECOVERY_REQUIRED)
  );
}

export function isRestoreNotAdmittedError(error: unknown): boolean {
  return String(error).includes(RESTORE_NOT_ADMITTED);
}

export function isRestoreUnchangedError(error: unknown): boolean {
  return String(error).includes(RESTORE_UNCHANGED);
}

// 作品の選択と、同じパスに開き直した DB も区別できる Native の束縛を照合する。
// 読めない場合は復元自体を妨げず、結果不明時の再開だけを諦める。
async function readRestoreBinding(
  lease: QuiescenceLease,
  path: string,
  projectId: string,
) {
  lease.openControlledReadPhase();
  try {
    if ((await getSetting(LAST_ACTIVE_PROJECT_KEY)) !== projectId) return null;
    return await captureNarrativeExtractionWorkspaceBinding(path);
  } catch {
    return null;
  } finally {
    lease.sealReadsForAuthorityCommit();
  }
}

function hasExactReadyProof(
  outcome: WorkspaceRestoreOutcome,
  previous: ReturnType<typeof useWorkspaceStore.getState>,
): boolean {
  if (
    outcome.operationOutcome === "succeeded" ||
    outcome.lifecycle.status !== "ready" ||
    outcome.lifecycle.activation !== "ready" ||
    outcome.lifecycle.bindingToken === null ||
    previous.workspaceLifecycleStatus !== "ready" ||
    previous.workspaceLifecycleActivation !== "ready" ||
    previous.workspaceLifecycleBindingToken === null ||
    previous.workspaceLifecycleBindingToken !== outcome.lifecycle.bindingToken
  ) {
    return false;
  }
  const observedRevision = previous.workspaceLifecycleRevision ?? 0;
  const currentRevision =
    useWorkspaceStore.getState().workspaceLifecycleRevision ?? observedRevision;
  // A lifecycle observation newer than this operation's proof invalidates the
  // old binding even when the opaque token happens to be retained by a
  // background projection. The exact revision is the operation boundary.
  return (
    observedRevision <= outcome.lifecycle.revision &&
    currentRevision <= outcome.lifecycle.revision
  );
}

/**
 * Replaces the active database behind the canonical Workspace quiescence
 * boundary. The lease is intentionally short of the subsequent page reload,
 * but a committed replacement releases it as renderer-teardown so no old-scope
 * continuation can start in the interval before the browser destroys the page.
 */
export async function restoreBackupWithWorkspaceAuthority(
  fileName: string,
): Promise<void> {
  const previousIdentity = getCurrentWorkspaceIdentity();
  if (!previousIdentity) {
    throw new Error(
      "NEX_WORKSPACE_RESTORE_AUTHORITY_UNAVAILABLE: cannot restore without a published Workspace identity",
    );
  }
  const { getState: get, setState: set } = useWorkspaceStore;
  const previousLifecycle = get();
  const projectId = getCurrentProjectId();
  const leaseArgs = [
    "workspace-restore",
    {
      transition: {
        kind: "workspace",
        from: {
          workspacePath: previousIdentity.path,
          workspaceOpenRevision: previousIdentity.openRevision,
          projectId,
        },
        to: {
          workspacePath: previousIdentity.path,
          workspaceOpenRevision: null,
          projectId: null,
        },
      },
    },
  ] as const;
  let switchStarted = false;
  // 復元の静止は当回の lease と記録切替が所有する。画面を未読込にすると、
  // 同じ束縛の Ready でも投影が編集画面を破棄するので、静止中の印は照合にだけ渡す。
  const scope = captureSaveRefusalScope(() => {
    const state = get();
    if (
      !switchStarted ||
      !state.workspaceHydrated ||
      state.workspaceSwitchInProgress
    )
      return state;
    return {
      ...state,
      workspaceSwitchInProgress: true,
      workspaceHydrated: false,
    };
  }, getLoadedProjectId);
  const stopWatchingProject = subscribeCurrentProjectChange(scope);
  let lease: QuiescenceLease | undefined;
  let resumeTabAutoSave: ((resume: boolean) => void) | undefined;
  let saveRefused = false;
  let rendererTerminal = false;
  let restorePreviousBinding = false;
  let republishForTabs = false;
  let resumeTabs = false;

  try {
    lease = await acquireQuiescenceLeaseAfterTimelapseGenesis(...leaseArgs);
    // Stop debounced work before the first await. The lease blocks new scoped
    // mutations while strict quiescence drains captures and writes admitted
    // before this replacement began.
    cancelWorkspaceScopedSchedules();
    await flushStrictQuiescence(undefined, {
      transition: lease.transition,
    });
    resumeTabAutoSave = await useTabStore.getState().suspendTabAutoSave();
    const previousBinding = await readRestoreBinding(
      lease,
      previousIdentity.path,
      projectId,
    );
    clearRetainedEditorRecoveryDraftsForScopeChange();

    // Keep the old identity published while old-scope persistence drains. It
    // becomes invalid only for the exact native replacement window.
    // 復元の排他 lease が作品の読込を止めている間に、旧読込の世代を一度だけ進める。
    advanceProjectLoadGeneration();
    beginWorkspaceSwitch();
    switchStarted = true;
    scope("before-unbind");
    setCurrentWorkspaceIdentity(null);
    const before = scope();
    // 結果が Ready 通知を追い越したときは、同じ束縛の再公開までタブ側で待つ。
    const recoverTabs = (canRepublish: boolean) => {
      if (!before.valid) return;
      const { same, attached } = scope();
      republishForTabs = same && canRepublish;
      resumeTabs =
        same || (attached && get().workspaceLifecycleStatus === "transition");
    };
    try {
      const outcome = await restoreBackup(fileName).catch((error: unknown) => {
        if (isUnsettledSaveError(error, "restore_backup")) {
          saveRefused = true;
          scope(error);
        }
        throw error;
      });
      const reason = outcome.reasonCode ? ` (${outcome.reasonCode})` : "";
      if (
        outcome.status === "restored" &&
        outcome.operationOutcome === "succeeded" &&
        outcome.lifecycle.status === "ready" &&
        outcome.lifecycle.activation === "ready" &&
        outcome.activation === "ready"
      ) {
        rendererTerminal = true;
      } else if (
        outcome.status === "unchanged" &&
        hasExactReadyProof(outcome, previousLifecycle)
      ) {
        // Only this operation-scoped proof can resume the full lifecycle
        // after admission; a string error marker is never sufficient.
        if (
          !applyWorkspaceLifecycleUnchangedProof(
            useWorkspaceStore.getState,
            useWorkspaceStore.setState,
            outcome.lifecycle,
          )
        ) {
          rendererTerminal = true;
          throw new Error(
            `${RESTORE_FORENSIC_RECOVERY_REQUIRED}: unchanged proof could not resume the lifecycle projection`,
          );
        }
        restorePreviousBinding = true;
        throw new Error(
          `${RESTORE_UNCHANGED}: restore left the exact binding unchanged${reason}`,
        );
      } else if (outcome.status === "not-admitted") {
        // 不受理でも別の切替が進行中なら、その持ち主の Ready まで公開しない。
        if (hasExactReadyProof(outcome, previousLifecycle)) recoverTabs(true);
        else if (outcome.lifecycle.status === "transition") recoverTabs(false);
        throw new Error(
          `${RESTORE_NOT_ADMITTED}: ${outcome.reasonCode ?? "lifecycle-not-admitted"}`,
        );
      } else if (
        outcome.status === "activated" &&
        outcome.lifecycle.status === "ready" &&
        outcome.lifecycle.activation === "ready" &&
        outcome.activation === "ready" &&
        outcome.operationOutcome !== "succeeded"
      ) {
        // The replacement authority is published but the operation failed;
        // the old renderer binding is invalid and must be torn down.
        rendererTerminal = true;
        throw new Error(
          `${RESTORE_FORENSIC_RECOVERY_REQUIRED}: restore activated a replacement after failure${reason}`,
        );
      } else {
        rendererTerminal = true;
        throw new Error(
          `${RESTORE_FORENSIC_RECOVERY_REQUIRED}: restore did not prove a resumable lifecycle outcome${reason}`,
        );
      }
    } catch (error) {
      if (saveRefused) {
        const { valid, completedOpen } = scope();
        restorePreviousBinding = valid;
        if (!valid) {
          cancelExplicitWorkspaceHydration(true);
          invalidateWorkspaceBindingForLifecycle();
          if (
            isCurrentWorkspaceIdentity(previousIdentity) ||
            (completedOpen &&
              isCurrentWorkspaceIdentity({
                path: completedOpen.workspacePath,
                openRevision: completedOpen.openRevision,
              }))
          )
            setCurrentWorkspaceIdentity(null);
          if (get().view !== "recovery") {
            set({
              view: "launcher",
              activeWorkspacePath: null,
              activeWorkspaceId: null,
              activeWorkspaceName: null,
              recoveryShell: null,
              workspaceHydrated: false,
              workspaceSwitchInProgress:
                get().workspaceLifecycleStatus === "transition",
            });
          }
        }
      } else if (isTerminalRestoreError(error)) {
        rendererTerminal = true;
      } else if (isPanelWindowsStillOpenError(error)) {
        // Main が Native を呼ぶ前に拒否。作品の交替・再読込も含めて照合する。
        restorePreviousBinding = scope().valid;
        if (!restorePreviousBinding) recoverTabs(false);
      } else if (
        !isRestoreNotAdmittedError(error) &&
        !isRestoreUnchangedError(error) &&
        before.valid &&
        previousBinding
      ) {
        const current = await readRestoreBinding(
          lease,
          previousIdentity.path,
          projectId,
        );
        if (
          current &&
          current.authorityId === previousBinding.authorityId &&
          current.generation === previousBinding.generation &&
          current.authorityInstanceId === previousBinding.authorityInstanceId
        ) {
          recoverTabs(true);
        }
      }
      throw error;
    }
  } finally {
    stopWatchingProject();
    const restoreBinding = !rendererTerminal && restorePreviousBinding;
    if (switchStarted) endWorkspaceSwitch({ restoreBinding });
    // タブの照合結果は記録の再開を許可しない。先に届いた同じ Ready は再公開しない。
    if (
      restoreBinding ||
      (!rendererTerminal && republishForTabs && !getCurrentWorkspaceIdentity())
    )
      setCurrentWorkspaceIdentity(previousIdentity);
    if (saveRefused && restorePreviousBinding) {
      set({ workspaceHydrated: previousLifecycle.workspaceHydrated });
    }
    resumeTabAutoSave?.(
      !rendererTerminal && (!switchStarted || restoreBinding || resumeTabs),
    );
    lease?.release({
      disposition: rendererTerminal ? "renderer-teardown" : "resume",
    });
  }
}

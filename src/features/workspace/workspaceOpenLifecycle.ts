import i18next from "@/lib/i18n";
import { invoke, isUnsettledSaveError } from "@/lib/tauri";
import { debugLog } from "@/lib/debugLog";
import { globalSettingsRepository } from "@/lib/globalSettings/repository";
import { toast } from "sonner";
import {
  beginSwitchAttempt,
  notifySwitchFailure,
} from "@/application/lifecycle/switchBlockedNotice";
import { isPanelWindowsStillOpenError } from "@/../electron/shared/panelWorkspaceSwitchError";
import { workspaceOpenErrorText } from "./workspaceOpenErrorText";
import {
  beginWorkspaceSwitch,
  endWorkspaceSwitch,
  invalidateWorkspaceBindingForLifecycle,
} from "@/features/timelapse/recorder";
import { acquireQuiescenceLeaseAfterTimelapseGenesis } from "@/features/timelapse/genesisQuiescence";
import {
  hydrateWorkspaceProject,
  initializeWorkspaceProject,
  invalidateWorkspaceProjectLoads,
} from "@/application/project/workspaceProjectCommands";
import {
  canProceedAfterChatStop,
  confirmStopActiveTurn,
} from "@/application/lifecycle/chatStopConfirm";
import {
  getCurrentImeWorkspaceIdentity,
  setCurrentImeWorkspaceIdentity,
} from "@/features/ime/workspaceScope";
import { setImeExportRefreshPaused } from "@/features/ime/scheduler";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import { type QuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { guardInlineAiBeforeLeave } from "@/features/editor/inlineAi/pendingGuard";
import { useTabStore } from "@/features/editor/tabStore";
import { clearRetainedEditorRecoveryDraftsForScopeChange } from "@/features/editor/editorSaveRegistry";
import {
  acquireWorkspaceProjectLoadLease,
  type WorkspaceProjectLoadLease,
} from "@/features/project/projectLoadGate";
import { hydrateWorkspaceStores } from "@/application/workspace/workspaceHydration";
import {
  getCurrentProjectId,
  getLoadedProjectId,
  subscribeCurrentProjectChange,
} from "@/application/project/currentProjectAuthority";
import { cancelWorkspaceScopedSchedules } from "@/application/workspace/workspaceScheduleQuiescence";
import type { GlobalSettings } from "@/lib/globalSettings/GlobalSettings";
import {
  describeSwitchError,
  describeSwitchErrorKind,
  isLifecycleTraceEnabled,
  reportWorkspaceSwitchFailure,
  type LifecycleInterruptionKind,
} from "@/application/lifecycle/lifecycleTrace";
import {
  beginWorkspaceOpenTrace,
  getActiveWorkspaceOpenTrace,
} from "./workspaceOpenTrace";
import {
  createWorkspaceOpenProjectLifecycleTiming,
  createWorkspaceOpenTransition,
  runWorkspaceOpenTraceStep,
  setWorkspaceOpenTraceTarget,
  startRuntimeCompositionTrace,
} from "./workspaceOpenTraceIntegration";
import {
  type NativeWorkspacePayload,
  type NativeWorkspaceLifecycleProof,
} from "./recovery/types";
import type { WorkspaceOpenRequestOutcome } from "./workspaceState";
import {
  applyNativeOpenOutcome,
  type NativeWorkspaceOpenResult,
} from "./recovery/applyNativeOpenOutcome";
import type { WorkspaceState } from "./workspaceState";
import {
  beginExplicitWorkspaceHydration,
  cancelExplicitWorkspaceHydration,
  captureSaveRefusalScope,
  isExplicitWorkspaceHydrationCurrent,
  isSameLifecycleBinding,
  noteExplicitWorkspaceHydration,
  resolveExplicitWorkspaceHydrationReadyProof,
} from "./workspaceLifecycleProjection";

type WorkspaceStoreGetter = () => WorkspaceState;
type WorkspaceStoreSetter = (partial: Partial<WorkspaceState>) => void;

let openWorkspaceInFlight = false;

export function createWorkspaceOpenHandler(
  get: WorkspaceStoreGetter,
  set: WorkspaceStoreSetter,
): WorkspaceState["openWorkspace"] {
  return async (
    path: string,
    source = "direct",
  ): Promise<WorkspaceOpenRequestOutcome> => {
    // 連打・多重呼び出しの in-flight ガード (Rust 側は open_lock で直列化
    // されるが、JS 側でも二重 open のキュー積みと quiesce の多重実行を防ぐ)。
    if (openWorkspaceInFlight) {
      debugLog.warn(
        "workspaceStore",
        "open_workspace already in flight; ignoring re-entry",
        path,
      );
      toast.info(i18next.t("workspace.openInProgress"));
      return "in-progress";
    }
    const attempt = beginSwitchAttempt();
    const trace =
      getActiveWorkspaceOpenTrace() ?? beginWorkspaceOpenTrace(source);
    if (guardInlineAiBeforeLeave()) {
      trace.fail();
      return "blocked";
    }
    openWorkspaceInFlight = true;
    const previous = get();
    const previousWorkspaceHydrated = previous.workspaceHydrated;
    const previousImeWorkspaceIdentity = getCurrentImeWorkspaceIdentity();
    const previousProjectId = getCurrentProjectId();
    let swapDone = false;
    let openResult: NativeWorkspacePayload | null = null;
    let openLifecycleProof: NativeWorkspaceLifecycleProof | null;
    let targetOpenRevision: number | null = null;
    let targetSettings: GlobalSettings | null = null;
    let projectLoadLease: WorkspaceProjectLoadLease | null = null;
    let quiescenceLease: QuiescenceLease | null = null;
    let resumeTabAutoSave: (() => void) | undefined;
    let nativeOpenRequested = false;
    let panelCloseBlocked = false;
    let blocked: Error | undefined;
    const scope = captureSaveRefusalScope(get, getLoadedProjectId);
    // 照合点の間に元の作品へ戻っても、交替した時点で当回の対象を失う。
    const stopWatchingProject = subscribeCurrentProjectChange(scope);
    let saveRefused = false;
    // Whether the replacement scope hydrated, and the error an open threw (if any).
    let switchHydrated = false;
    let openThrew: { readonly error: unknown } | null = null;
    // 生成中の応答の中断を断られた時は、lease も native の open も始まっていないので報告しない。
    let openDeclined = false;
    // The interruption that ends the hydration, named just before its throw (for errorKind).
    let interruption: LifecycleInterruptionKind | null = null;
    try {
      // 生成中の応答があれば、静止の lease の前に中断を確認する（断れば開かない）。
      const stopDecision = confirmStopActiveTurn("switch", "workspace_switch");
      if (
        stopDecision !== true &&
        !canProceedAfterChatStop(await stopDecision)
      ) {
        openDeclined = true;
        trace.fail();
        return "blocked";
      }
      quiescenceLease = await acquireQuiescenceLeaseAfterTimelapseGenesis(
        "workspace-open",
        {
          allowDegraded: true,
          transition: createWorkspaceOpenTransition(
            {
              workspacePath: get().activeWorkspacePath,
              workspaceOpenRevision: get().workspaceOpenRevision,
              projectId: previousProjectId,
            },
            path,
          ),
        },
      );
      // The hook observes this state in a passive effect, too late to prevent
      // a write completion between cancellation and that effect from queuing
      // another old-scope IME refresh. Close scheduler admission synchronously
      // before canceling timers or publishing the transition.
      setImeExportRefreshPaused(true);
      // Debounced snapshot writes carry the old Project id. Stop them before
      // any await so they cannot wake up against the replacement database.
      cancelWorkspaceScopedSchedules();
      set({
        error: null,
        workspaceSwitchInProgress: true,
        workspaceHydrated: false,
      });
      // Exclude new Project loads, invalidate every load bound to the old DB,
      // and await the complete load operation before quiescing/switching. The
      // lease remains held through initCurrentProject + identity publication.
      // The gate's two marks are for the journey only: both are made, or neither, by the opt-in.
      const gateMarks = isLifecycleTraceEnabled();
      if (gateMarks) {
        performance.mark("grimodex.workspaceOpen.gate.enter");
      }
      projectLoadLease = await runWorkspaceOpenTraceStep(
        trace,
        "project-load-gate",
        () => acquireWorkspaceProjectLoadLease(invalidateWorkspaceProjectLoads),
      );
      if (gateMarks) {
        performance.mark("grimodex.workspaceOpen.gate.exit");
      }
      // DB コマンドの async 化 (M3) で save と open_workspace が並行しうる。
      // swap を跨いだ in-flight write が旧 workspace の内容を新 workspace の
      // DB に落とさないよう、切替前に書き込みを静止させる:
      // (a) マウント中の全 AutoSave を flush、(b) pending scene write の完了
      // 待ち、(c) timelapse recorder の flush。1 件でも失敗した場合は例外を
      // outer catch へ伝え、native open_workspace より前に切替を中断する。
      // 旧 DB/UI binding と dirty editor はそのまま維持される。
      await runWorkspaceOpenTraceStep(trace, "strict-quiescence", () =>
        flushStrictQuiescence(undefined, {
          transition: quiescenceLease?.transition,
        }),
      );
      // 同じ作品 ID のコピーでも、旧配置の予約を DB 交換後に発火させない。
      resumeTabAutoSave = await useTabStore.getState().suspendTabAutoSave();
      // Existing Project lifecycles and every old-scope persistence surface
      // have now settled. Keep the old identity published until this point so
      // an interrupted create/update can complete or roll back against the
      // database it actually owns; only the native swap window is unbound.
      scope("before-unbind");
      setCurrentImeWorkspaceIdentity(null);
      // 切替開始 (r5 状態機械): recorder のキュー破棄 + 束縛無効化。切替中の
      // flush 再試行が open 完了後に新 workspace の hash chain へ旧イベントを
      // 混入させるのを防ぐ (C1)。記録の再開は「命令」ではなく、正規 rebind
      // (projectStore の initRecorderForProject) の完了だけが束縛を有効に戻す。
      //
      // begin〜end は swap (open_workspace invoke) だけを正確に括る。end を
      // openWorkspace 全体の finally に置くと、set({view}) 以降の await 中に
      // React が EditorScreen を mount して走らせた正規 rebind
      // (loadProject → initRecorderForProject) が switchInProgress=true の
      // bystander と誤判定され、束縛が二度と書かれない (= 記録の恒久停止)。
      // swap の成否が確定した時点で切替は終わり、以降の記録可否は
      // bindingInvalidated (rebind 完了まで true) が閉じる。
      // 既知残余 (理論値): end 後〜正規 rebind 前に完了した別経路の init は
      // 束縛を書けるが、その init は swap 済みの新 DB から tail を読むため
      // 「旧 workspace の束縛で新 chain に書く」誤束縛にはならない。
      beginWorkspaceSwitch();
      try {
        // Runtime benchmark origin: native workspace open starts here. The
        // consumer ends the interval only after a seeded scene is visible, so
        // this cannot accidentally regress to measuring bridge/header readiness.
        performance.mark("grimodex.workspaceOpen.start");
        const compositionReady = startRuntimeCompositionTrace(trace);
        void compositionReady.catch(() => undefined);
        nativeOpenRequested = true;
        const nativeOpenOutcome = applyNativeOpenOutcome(
          await runWorkspaceOpenTraceStep(trace, "native-ipc", async () => {
            const before = get();
            scope();
            try {
              return await invoke<NativeWorkspaceOpenResult>("open_workspace", {
                path,
              });
            } catch (error) {
              if (isUnsettledSaveError(error, "open_workspace")) {
                saveRefused = true;
                scope(error);
              } else if (isPanelWindowsStillOpenError(error)) {
                panelCloseBlocked = true;
                // 静止の前に控えた束縛と、見えている lifecycle が同じ時だけ、境界の前とみなす。
                nativeOpenRequested = ![before, get()].every((state) =>
                  isSameLifecycleBinding(previous, state),
                );
              }
              throw error;
            }
          }),
          path,
        );
        if (nativeOpenOutcome.kind === "not-admitted") {
          // NotAdmitted proves only that this request did not start.  The
          // concurrent owner may still be draining/replacing the workspace,
          // so never restore hydration, IME, recorder, or the old binding.
          swapDone = true;
          cancelExplicitWorkspaceHydration(true);
          invalidateWorkspaceBindingForLifecycle();
          // この open の前の identity か、完了済み open の identity と一致する IME identity は外す
          // （保存拒否の照合不能の枝と同じ条件）。
          const { completedOpen } = scope();
          const restoredIdentity = getCurrentImeWorkspaceIdentity();
          if (
            (restoredIdentity?.path === previous.activeWorkspacePath &&
              restoredIdentity.openRevision ===
                previous.workspaceOpenRevision) ||
            (completedOpen &&
              restoredIdentity?.path === completedOpen.workspacePath &&
              restoredIdentity.openRevision === completedOpen.openRevision)
          )
            setCurrentImeWorkspaceIdentity(null);
          set({
            view: "launcher",
            workspaceSwitchInProgress: false,
            workspaceHydrated: false,
            error: `Workspace transition was not admitted (${nativeOpenOutcome.reasonCode})`,
          });
          return "blocked";
        }
        if (nativeOpenOutcome.kind === "recovery") {
          swapDone = true;
          set(nativeOpenOutcome.state);
          return nativeOpenOutcome.status;
        }
        if (nativeOpenOutcome.kind === "invalid") {
          // A structured Open result without its operation-specific lifecycle
          // proof is not a usable authority handoff. The Native operation may
          // already have changed the authority, so keep the renderer in the
          // launcher and require a fresh lifecycle snapshot/retry.
          swapDone = true;
          set({
            view: "launcher",
            workspaceSwitchInProgress: false,
            workspaceHydrated: false,
            activeWorkspacePath: null,
            activeWorkspaceId: null,
            activeWorkspaceName: null,
            recoveryShell: null,
            error: nativeOpenOutcome.reasonCode,
          });
          return "failed";
        }
        openResult = nativeOpenOutcome.workspace;
        openLifecycleProof = nativeOpenOutcome.lifecycle;
        swapDone = true;
        targetOpenRevision = get().workspaceOpenRevision + 1;
        if (openLifecycleProof) {
          beginExplicitWorkspaceHydration({
            workspacePath: path,
            workspaceId: openResult.workspaceId ?? path,
            workspaceName: openResult.name,
            openRevision: targetOpenRevision,
            lifecycleRevision: openLifecycleProof.revision,
            lifecycleBindingToken: openLifecycleProof.bindingToken,
          });
        }
        await compositionReady;
      } finally {
        // swap 未実行の失敗 = 旧 workspace 続行なので旧束縛は依然正しい →
        // 復元して記録をそのまま再開する。swap 済みなら束縛は無効のまま =
        // 正規 rebind (initRecorderForProject) の完了だけが記録を再開する。
        // Once the Native request has been issued, a rejected Promise is not
        // proof that the old authority remained untouched.  Only failures
        // before the IPC boundary may restore the old recorder binding;
        // admitted/unknown Native failures must remain fail-closed until the
        // lifecycle snapshot proves an exact Unchanged result.
        // 別窓が閉じず Main が Native の前に断った時は、境界の前の失敗に当たる。
        if (saveRefused) nativeOpenRequested = !scope().valid;
        endWorkspaceSwitch({
          restoreBinding: !swapDone && !nativeOpenRequested,
        });
      }
      if (!openResult || targetOpenRevision === null) {
        throw new Error("Workspace swap completed without target identity");
      }
      const result = openResult;
      const nextOpenRevision = targetOpenRevision;
      // The native binding now points at the target Workspace and the old UI
      // remains semantically unavailable. Permit this controlled target
      // hydration phase; reads are sealed again before identity publication.
      quiescenceLease.openTargetReadPhase();
      // Resolve the current Project before the editor view renders so that
      // panels reading currentProjectId have a value to work with.
      const projectId = await runWorkspaceOpenTraceStep(
        trace,
        "project-resolution",
        initializeWorkspaceProject,
      );
      // Re-read global settings after open_workspace updated them
      const settings = await runWorkspaceOpenTraceStep(
        trace,
        "settings-reread",
        () => globalSettingsRepository.read(),
      );
      targetSettings = settings;
      await runWorkspaceOpenTraceStep(trace, "workspace-hydration", () =>
        hydrateWorkspaceStores({
          projectId,
          settings,
          isExisting: result.isExisting,
        }),
      );
      if (!projectLoadLease) {
        throw new Error("Workspace Project-load lease was released too early");
      }
      // Hydrate the replacement Project for every Workspace open while the
      // Workspace-owned gate still excludes user Project switches. This path
      // deliberately skips a second strict flush: the old UI was drained
      // before native open, and flushing it after the swap could write stale
      // content into the replacement database.
      await hydrateWorkspaceProject(
        projectId,
        projectLoadLease.projectLoadContext,
        path,
        nextOpenRevision,
        createWorkspaceOpenProjectLifecycleTiming(trace),
      );
      const hydrationEvidence = openLifecycleProof
        ? {
            workspacePath: path,
            workspaceId: result.workspaceId ?? path,
            workspaceName: result.name,
            openRevision: nextOpenRevision,
            lifecycleRevision: openLifecycleProof.revision,
            lifecycleBindingToken: openLifecycleProof.bindingToken,
          }
        : null;
      if (
        hydrationEvidence &&
        !isExplicitWorkspaceHydrationCurrent(hydrationEvidence)
      ) {
        interruption = "superseded";
        throw new Error(
          "Workspace hydration was superseded before authority publication",
        );
      }
      setWorkspaceOpenTraceTarget(trace, {
        projectId,
        workspacePath: path,
        workspaceOpenRevision: nextOpenRevision,
      });
      const authorityPublishSpan = trace.startSpan("authority-publish");
      quiescenceLease.transition?.updateTarget({
        workspaceOpenRevision: nextOpenRevision,
        projectId,
      });
      // Publish identity/ready only after Project critical snapshots and every
      // other mandatory Workspace surface have committed. The gate stays held
      // through this publication, so a queued Project load cannot supersede
      // the mandatory hydrate in between.
      quiescenceLease.sealReadsForAuthorityCommit();
      if (hydrationEvidence) {
        const ready =
          resolveExplicitWorkspaceHydrationReadyProof(hydrationEvidence);
        const lifecycle = get();
        const lifecycleRevision = lifecycle.workspaceLifecycleRevision ?? 0;
        if (
          !ready ||
          lifecycleRevision > ready.revision ||
          (lifecycleRevision === ready.revision &&
            (lifecycle.workspaceLifecycleStatus !== "ready" ||
              lifecycle.workspaceLifecycleActivation !== "ready" ||
              lifecycle.workspaceLifecycleBindingToken !== ready.bindingToken))
        ) {
          interruption = "lifecycle_changed";
          throw new Error(
            "Native lifecycle changed before explicit workspace hydration completed",
          );
        }
      }
      setCurrentImeWorkspaceIdentity({
        path,
        openRevision: nextOpenRevision,
      });
      // タブの復元時はまだ作業場の識別情報がない。公開した今の束縛で購読を始める。
      useTabStore.getState().initAutoSave(projectId);
      set({
        view: "editor",
        activeWorkspacePath: path,
        // Keep an old native binding usable during a rolling development
        // upgrade. Current backends always return workspaceId.
        activeWorkspaceId: result.workspaceId ?? path,
        workspaceOpenRevision: nextOpenRevision,
        activeWorkspaceName: result.name,
        globalSettings: settings,
        workspaceHydrated: false,
        recoveryShell: null,
      });
      quiescenceLease.transition?.advance("authority-commit");
      set({
        workspaceSwitchInProgress: false,
        workspaceHydrated: true,
      });
      if (hydrationEvidence) {
        noteExplicitWorkspaceHydration(hydrationEvidence);
      }
      // Only discard the old scope's detached drafts after the replacement
      // authority has hydrated and been published. Recovery-required and
      // post-swap hydration failures keep them available to the RecoveryShell.
      clearRetainedEditorRecoveryDraftsForScopeChange();
      quiescenceLease.transition?.advance("new-scope-hydrated");
      switchHydrated = true;
      authorityPublishSpan.finish();
      return "opened";
    } catch (e) {
      trace.fail();
      openThrew = { error: e };
      if (saveRefused) {
        const { attached, same, valid, completedOpen } = scope();
        const error = i18next.t("workspace.switchBlockedBySave");
        const state = get();
        const explain = attached && !state.error;
        if (valid) {
          setCurrentImeWorkspaceIdentity(previousImeWorkspaceIdentity);
          set({ workspaceHydrated: true });
        } else if (state.view !== "recovery") {
          // 再 Open 後も Ready 未着なら status は回復時のまま。実際の回復画面だけを残す。
          // Ready が切替印を下ろしても、当回の lease は finally まで残る。
          cancelExplicitWorkspaceHydration(true);
          invalidateWorkspaceBindingForLifecycle();
          const identity = getCurrentImeWorkspaceIdentity();
          if (
            (identity?.path === previous.activeWorkspacePath &&
              identity.openRevision === previous.workspaceOpenRevision) ||
            (completedOpen &&
              identity?.path === completedOpen.workspacePath &&
              identity.openRevision === completedOpen.openRevision)
          )
            setCurrentImeWorkspaceIdentity(null);
          // Native 未発行の切替先を回復画面の再試行先にしない。
          set({
            view: "launcher",
            activeWorkspacePath: null,
            activeWorkspaceId: null,
            activeWorkspaceName: null,
            ...(explain && { error }),
            workspaceHydrated: false,
            workspaceSwitchInProgress:
              state.workspaceLifecycleStatus === "transition",
            recoveryShell: null,
          });
        }
        if (same && (valid || explain)) toast.error(error);
        return "failed";
      }
      cancelExplicitWorkspaceHydration();
      // open 失敗時も recorder への命令的な復帰はしない (r5)。束縛の扱いは
      // swap を括る endWorkspaceSwitch({restoreBinding}) が一元的に決めた。
      // swap 後の後続処理の失敗では束縛は無効のまま = 次の正規 rebind まで
      // イベントは warn 付きで破棄される (誤束縛での混入より安全側)。
      const error = panelCloseBlocked
        ? i18next.t("workspace.switchBlockedByPanelWindow")
        : e instanceof Error
          ? e.message
          : String(e);
      if (panelCloseBlocked) toast.error(error);
      if (swapDone && openResult && targetOpenRevision !== null) {
        // Native authority has already changed. Publish the target session's
        // metadata even though hydration failed, so every renderer guard sees
        // a new DB generation instead of presenting the previous Workspace as
        // active. Identity remains null and hydration false until a retry.
        set({
          view: "launcher",
          activeWorkspacePath: path,
          activeWorkspaceId: openResult.workspaceId ?? path,
          workspaceOpenRevision: targetOpenRevision,
          activeWorkspaceName: openResult.name,
          ...(targetSettings ? { globalSettings: targetSettings } : {}),
          error,
          workspaceHydrated: false,
          recoveryShell: null,
        });
      } else if (nativeOpenRequested) {
        // The request crossed the Native lifecycle boundary, but no usable
        // terminal outcome was received. Treat the old binding as untrusted:
        // an admitted Open may already have retired it or entered recovery.
        // If the lifecycle event won the race, preserve its RecoveryShell;
        // otherwise leave an unhydrated launcher until a fresh snapshot/Open
        // proves the next authority. Never restore the previous IME or
        // recorder binding from this error path.
        const lifecycle = get();
        if (
          lifecycle.workspaceLifecycleStatus === "recovery-required" ||
          lifecycle.view === "recovery"
        ) {
          set({ error });
        } else {
          set({
            view: "launcher",
            activeWorkspacePath: path,
            activeWorkspaceId: null,
            activeWorkspaceName: null,
            error,
            workspaceHydrated: false,
            workspaceSwitchInProgress:
              lifecycle.workspaceLifecycleStatus === "transition",
            recoveryShell: null,
          });
        }
      } else {
        // Failure before the Native lifecycle boundary leaves the previous
        // binding valid, so restore its semantic-ready state.
        set({
          error,
          workspaceHydrated: previousWorkspaceHydrated,
          ...(get().view === "loading" ? { view: "launcher" as const } : {}),
        });
        // 執筆画面には `error` を出す場所が無いので、ここで知らせる。
        // 別窓を閉じられなかった中止は、上で専用の文を出し済み。
        if (!panelCloseBlocked && get().view === "editor") {
          if (e instanceof Error && e.name === "StrictQuiescenceError") {
            blocked = e;
          } else {
            toast.error(workspaceOpenErrorText(error, (key) => i18next.t(key)));
          }
        }
      }
      if (!swapDone && !nativeOpenRequested && previousWorkspaceHydrated) {
        setCurrentImeWorkspaceIdentity(previousImeWorkspaceIdentity);
      }
      return "failed";
    } finally {
      // Every exit that did not hydrate is reported once, for the journey only, except a
      // refusal to stop the running reply (no open began then). With the gate closed
      // nothing here is evaluated, and a failing report never changes the open's result.
      if (!switchHydrated && !openDeclined && isLifecycleTraceEnabled()) {
        try {
          reportWorkspaceSwitchFailure(
            createWorkspaceOpenTransition(
              {
                workspacePath: previous.activeWorkspacePath,
                workspaceOpenRevision: previous.workspaceOpenRevision,
                projectId: previousProjectId,
              },
              path,
            ),
            {
              outcome: openThrew === null ? "returned" : "threw",
              ...describeSwitchError(openThrew?.error),
              errorKind:
                openThrew === null
                  ? null
                  : describeSwitchErrorKind(openThrew.error, interruption),
              view: get().view,
              switchInProgress: get().workspaceSwitchInProgress,
              leaseAcquired: quiescenceLease !== null,
              projectLoadGateAcquired: projectLoadLease !== null,
              nativeOpenRequested,
              swapDone,
              saveRefused,
              panelCloseBlocked,
            },
          );
        } catch {
          // Observability must never change the open's result.
        }
      }
      if (
        !swapDone &&
        !nativeOpenRequested &&
        isSameLifecycleBinding(previous, get())
      ) {
        resumeTabAutoSave?.();
      }
      stopWatchingProject();
      projectLoadLease?.release();
      quiescenceLease?.release();
      if (
        get().workspaceSwitchInProgress &&
        get().workspaceLifecycleStatus !== "transition"
      ) {
        set({ workspaceSwitchInProgress: false });
      }
      if (!get().workspaceSwitchInProgress) {
        setImeExportRefreshPaused(false);
      }
      openWorkspaceInFlight = false;
      if (blocked) {
        // lease の解除で入力欄の参加者が戻ってから、知らせの写しを取る。
        await Promise.resolve();
        notifySwitchFailure(
          blocked,
          i18next.t("autoSave.unresolvedChanges"),
          () => get().openWorkspace(path, source),
          attempt,
        );
      }
    }
  };
}

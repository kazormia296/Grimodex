import { useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import {
  createCloseQuiescenceController,
  type CloseQuiescenceController,
} from "@/application/lifecycle/closeQuiescenceController";
import { discardAllRegisteredEditorDrafts } from "@/features/editor/editorSaveRegistry";
import {
  consumeWebEditorHandoffRequest,
  subscribeWebEditorHandoffRequests,
} from "@/features/import/webEditorHandoffRequest";
import { useLicenseStateListener } from "@/features/license/useLicenseStateListener";
import { useExternalMountListener } from "@/features/external-mount/useExternalMountListener";
import { ensureSemanticIndexesOnOpen } from "@/features/semantic-search/autoIndex";
import { subscribeSemanticRetryAfterLifecycle } from "@/features/semantic-search/semanticLifecycle";
import { useModelDownloadListener } from "@/features/semantic-search/useModelDownloadListener";
import { useReindexProgressListener } from "@/features/semantic-search/useReindexProgressListener";
import { useReleaseNotesGate } from "@/features/release-notes/useReleaseNotesGate";
import { useUpdateChecker } from "@/features/updater/useUpdateChecker";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useTabStore } from "@/features/editor/tabStore";
import {
  createEditorInputScopeKey,
  waitForForegroundEditorInputReady,
} from "@/features/editor/editorInputReady";
import { useProjectStore } from "@/features/project/projectStore";
import { useSyncUiScale } from "@/features/workspace/useSyncUiScale";
import type { RuntimeCapabilities } from "@/runtime/runtimeCapabilities";
import { debugLog, useDebugLogStore } from "@/lib/debugLog";
import {
  isInlineAiPending,
  guardInlineAiPending,
} from "@/features/editor/inlineAi/pendingGuard";
import { matchesMod } from "@/lib/platform";
import { closeWindow, onWindowCloseRequested } from "@/lib/windowControls";
import { exportRecoveryDrafts } from "@/application/lifecycle/exportRecoveryDrafts";
import { discardQuiescenceParticipants } from "@/application/lifecycle/quiescenceParticipants";
import { discardQuiescenceProviders } from "@/lib/quiescenceProviders";
import { hasUnresolvedEditorChanges } from "@/lib/editorQuiescence";
import { useTranslation } from "react-i18next";
import { changeUiLanguage } from "@/lib/i18n";
import {
  applyCloseFailureToDialogState,
  classifyCloseFailure,
} from "@/application/lifecycle/closeFailureClassification";
import { useApplicationTheme } from "./applicationTheme";
import { useRootDisplaySettings } from "./rootDisplaySettings";
import { useUnsavedEditsBootstrap } from "./unsavedEditsBootstrap";

export { applyCloseFailureToDialogState, classifyCloseFailure };

export function ApplicationBootstrapHost({
  onWebEditorImportRequested,
  renderCloseFailureDialog,
  runtimeCapabilities,
}: {
  onWebEditorImportRequested: () => void;
  runtimeCapabilities: RuntimeCapabilities;
  renderCloseFailureDialog: (props: {
    open: boolean;
    onCancel: () => void;
    onRetry: () => void;
    onExport: () => void;
    onDiscard: () => void;
  }) => ReactNode;
}) {
  const activeWorkspacePath = useWorkspaceStore(
    (state) => state.activeWorkspacePath,
  );
  const workspaceOpenRevision = useWorkspaceStore(
    (state) => state.workspaceOpenRevision,
  );
  const workspaceSwitchInProgress = useWorkspaceStore(
    (state) => state.workspaceSwitchInProgress,
  );
  const workspaceHydrated = useWorkspaceStore(
    (state) => state.workspaceHydrated,
  );
  const initialize = useWorkspaceStore((state) => state.initialize);
  const theme = useWorkspaceStore(
    (state) => state.globalSettings?.theme ?? "system",
  );
  const colorTheme = useWorkspaceStore(
    (state) => state.globalSettings?.colorTheme,
  );
  const uiLanguage = useWorkspaceStore(
    (state) => state.globalSettings?.uiLanguage ?? "ja",
  );
  const currentProjectId = useProjectStore((state) => state.currentProjectId);
  const tabStateHydrated = useTabStore((state) => state.tabStateHydrated);
  const toggleDebugLog = useDebugLogStore((state) => state.toggle);
  const { t } = useTranslation();
  const [closeFailures, setCloseFailures] = useState<ReturnType<
    typeof classifyCloseFailure
  > | null>(null);
  const [quiescenceSettledRevision, setQuiescenceSettledRevision] = useState(0);
  const closeControllerRef = useRef<CloseQuiescenceController | null>(null);

  useEffect(
    () =>
      subscribeSemanticRetryAfterLifecycle(() => {
        setQuiescenceSettledRevision((revision) => revision + 1);
      }),
    [],
  );

  useEffect(
    () =>
      subscribeWebEditorHandoffRequests(() => {
        if (consumeWebEditorHandoffRequest()) onWebEditorImportRequested();
      }),
    [onWebEditorImportRequested],
  );

  useReindexProgressListener();
  useModelDownloadListener();
  useUpdateChecker();
  useReleaseNotesGate();
  useExternalMountListener();
  useLicenseStateListener();
  useUnsavedEditsBootstrap();

  const foregroundEditorScopeKey = createEditorInputScopeKey({
    projectId: currentProjectId,
    workspacePath: activeWorkspacePath,
    workspaceOpenRevision,
  });
  useEffect(() => {
    if (
      runtimeCapabilities.localAi &&
      workspaceHydrated &&
      !workspaceSwitchInProgress &&
      tabStateHydrated &&
      currentProjectId &&
      activeWorkspacePath
    ) {
      const controller = new AbortController();
      void waitForForegroundEditorInputReady({
        signal: controller.signal,
        expectedProjection: {
          authorities: ["workspace", "linear"],
          scopeKey: foregroundEditorScopeKey,
        },
      }).then((editorReady) => {
        if (controller.signal.aborted) return;
        if (!editorReady) {
          debugLog.warn(
            "semantic-search",
            "foreground Editor readiness timed out; starting background indexing",
          );
        }
        void ensureSemanticIndexesOnOpen(currentProjectId, activeWorkspacePath);
      });
      return () => controller.abort();
    }
    return undefined;
  }, [
    activeWorkspacePath,
    currentProjectId,
    foregroundEditorScopeKey,
    tabStateHydrated,
    workspaceHydrated,
    workspaceOpenRevision,
    workspaceSwitchInProgress,
    quiescenceSettledRevision,
    runtimeCapabilities.localAi,
  ]);

  useEffect(() => {
    void changeUiLanguage(uiLanguage);
  }, [uiLanguage]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void (async () => {
      try {
        const controller = createCloseQuiescenceController({
          hasImmediateVeto: guardInlineAiPending,
          flush: flushStrictQuiescence,
          close: closeWindow,
          discard: () => {
            discardQuiescenceProviders();
            discardQuiescenceParticipants();
            discardAllRegisteredEditorDrafts();
          },
          onFailure: (error) => {
            applyCloseFailureToDialogState(setCloseFailures, error);
          },
        });
        closeControllerRef.current = controller;
        const un = await onWindowCloseRequested(controller.handleCloseRequest);
        if (disposed) un();
        else unlisten = un;
      } catch {
        // Non-native runtimes use beforeunload below.
      }
    })();
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      const inlineAiPending = isInlineAiPending();
      const discardAllowed =
        event.isTrusted &&
        closeControllerRef.current?.allowDiscardUnload(!inlineAiPending);
      if (
        inlineAiPending ||
        (!discardAllowed && hasUnresolvedEditorChanges())
      ) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const onPageHide = (event: PageTransitionEvent) => {
      // Another unload veto can still win after our beforeunload handler.
      if (event.isTrusted && !event.persisted) {
        closeControllerRef.current?.commitDiscardOnPageHide();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      disposed = true;
      closeControllerRef.current?.cancel();
      closeControllerRef.current = null;
      unlisten?.();
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, []);

  useApplicationTheme(theme, colorTheme);

  useRootDisplaySettings();

  useEffect(() => {
    initialize();
  }, [initialize]);

  useSyncUiScale();

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (
        matchesMod(event) &&
        event.shiftKey &&
        event.key.toLowerCase() === "d"
      ) {
        event.preventDefault();
        toggleDebugLog();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleDebugLog]);

  return renderCloseFailureDialog({
    open: closeFailures !== null,
    onCancel: () => {
      closeControllerRef.current?.cancel();
      setCloseFailures(null);
    },
    onRetry: () => {
      setCloseFailures(null);
      closeControllerRef.current?.retry();
    },
    onExport: () => {
      if (!closeFailures) return;
      void exportRecoveryDrafts(closeFailures).catch(() => {
        toast.error(t("closeSaveFailure.exportFailed"));
      });
    },
    onDiscard: () => {
      closeControllerRef.current?.discardAndClose();
    },
  });
}

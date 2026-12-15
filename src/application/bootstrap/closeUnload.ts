import type { CloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import { getAutoSaveRegistryRevision } from "@/hooks/useAutoSave";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import { isElectron } from "@/lib/shell";
import { getActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import {
  captureCloseParticipants,
  getQuiescenceParticipantRegistryRevision,
  discardQuiescenceParticipants,
} from "@/application/lifecycle/quiescenceParticipants";
import {
  collectEditorRecoveryDrafts,
  captureEditorDraftGenerations,
  discardAllRegisteredEditorDrafts,
} from "@/features/editor/editorSaveRegistry";
import { isInlineAiBlockingLeave } from "@/features/editor/inlineAi/pendingGuard";
import { hasUnresolvedEditorChanges } from "@/lib/editorQuiescence";
import {
  captureQuiescenceProviderGenerations,
  collectQuiescenceProviderRecovery,
  discardQuiescenceProviders,
} from "@/lib/quiescenceProviders";

// 窓内の比較専用。書き出しと違い、一件でも読めなければ終了を拒否する。
export function captureCloseDrafts(discard: boolean): () => boolean {
  const snapshot = () =>
    JSON.stringify([
      getCurrentWorkspaceIdentity(),
      getLoadedProjectId(),
      getAutoSaveRegistryRevision(),
      captureEditorDraftGenerations(),
      getQuiescenceParticipantRegistryRevision(),
      captureQuiescenceProviderGenerations(),
      hasUnresolvedEditorChanges(),
      collectEditorRecoveryDrafts(true),
      captureCloseParticipants(),
      collectQuiescenceProviderRecovery(true),
    ]);
  const selected = snapshot();
  return () =>
    (discard || !hasUnresolvedEditorChanges()) &&
    !getActiveTurnStopper()?.isActive() &&
    !isInlineAiBlockingLeave() &&
    selected === snapshot();
}

export function discardCloseDrafts(): void {
  discardQuiescenceProviders();
  discardQuiescenceParticipants();
  discardAllRegisteredEditorDrafts();
}

export function shouldVetoBeforeUnload(
  isTrusted: boolean,
  controller: CloseQuiescenceController | null,
): boolean {
  if (controller?.isDiscarding()) return true;
  const inlineAiPending = isInlineAiBlockingLeave();
  const discardAllowed =
    !isElectron() &&
    isTrusted &&
    controller?.allowDiscardUnload(!inlineAiPending);
  return inlineAiPending || (!discardAllowed && hasUnresolvedEditorChanges());
}

export function installCloseUnload(
  controller: CloseQuiescenceController | null,
) {
  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (shouldVetoBeforeUnload(event.isTrusted, controller)) {
      event.preventDefault();
      event.returnValue = "";
    }
  };
  const onPageHide = (event: PageTransitionEvent) => {
    // Another unload veto can still win after our beforeunload handler.
    if (event.isTrusted && !event.persisted)
      controller?.commitDiscardOnPageHide();
  };
  window.addEventListener("beforeunload", onBeforeUnload);
  if (!isElectron()) window.addEventListener("pagehide", onPageHide);
  return () => {
    window.removeEventListener("beforeunload", onBeforeUnload);
    window.removeEventListener("pagehide", onPageHide);
  };
}

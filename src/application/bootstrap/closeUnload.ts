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
import { allowAllBeatDiscards } from "@/features/editor/beat/unplacedBeatsStore";
import { isInlineAiBlockingLeave } from "@/features/editor/inlineAi/pendingGuard";
import { hasUnresolvedEditorChanges } from "@/lib/editorQuiescence";
import {
  captureQuiescenceProviderGenerations,
  collectQuiescenceProviderRecovery,
  discardQuiescenceProviders,
} from "@/lib/quiescenceProviders";

// 窓内の比較専用。書き出しと違い、一件でも読めなければ終了を拒否する。
function readDrafts() {
  return {
    state: [
      getCurrentWorkspaceIdentity(),
      getLoadedProjectId(),
      getAutoSaveRegistryRevision(),
      captureEditorDraftGenerations(),
      getQuiescenceParticipantRegistryRevision(),
      captureQuiescenceProviderGenerations(),
      hasUnresolvedEditorChanges(),
    ],
    documents: collectEditorRecoveryDrafts(true),
    participants: captureCloseParticipants(),
    providers: collectQuiescenceProviderRecovery(true),
  };
}

export function captureCloseDrafts(
  discard: boolean,
  selected = JSON.stringify(readDrafts()),
): () => boolean {
  return () =>
    (discard || !hasUnresolvedEditorChanges()) &&
    !getActiveTurnStopper()?.isActive() &&
    !isInlineAiBlockingLeave() &&
    selected === JSON.stringify(readDrafts());
}

// 比較に使う写しそのものから書き出し分を切り出す。可変の回復値は持ち越さない。
export function captureSwitchDrafts() {
  const revision = getQuiescenceParticipantRegistryRevision();
  const selected = JSON.stringify(readDrafts());
  const { documents, participants, providers } = JSON.parse(
    selected,
  ) as ReturnType<typeof readDrafts>;
  const drafts = {
    documents,
    participants: participants
      .map((p) => p.recovery)
      .filter((draft) => draft != null),
    providers,
  };
  if (!documents.length && !drafts.participants.length && !providers.length)
    return;
  const same = captureCloseDrafts(true, selected);
  // 回復値の読み出し中に登録・解除が起きても通さない。
  return {
    drafts,
    same: () =>
      same() && revision === getQuiescenceParticipantRegistryRevision(),
  };
}

export function discardCloseDrafts(): void {
  discardQuiescenceProviders();
  discardQuiescenceParticipants();
  discardAllRegisteredEditorDrafts();
  allowAllBeatDiscards();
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

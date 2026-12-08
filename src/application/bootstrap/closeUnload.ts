import type { CloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import { discardQuiescenceParticipants } from "@/application/lifecycle/quiescenceParticipants";
import { discardAllRegisteredEditorDrafts } from "@/features/editor/editorSaveRegistry";
import { isInlineAiPending } from "@/features/editor/inlineAi/pendingGuard";
import { hasUnresolvedEditorChanges } from "@/lib/editorQuiescence";
import { discardQuiescenceProviders } from "@/lib/quiescenceProviders";

export function discardCloseDrafts(): void {
  discardQuiescenceProviders();
  discardQuiescenceParticipants();
  discardAllRegisteredEditorDrafts();
}

export function shouldVetoBeforeUnload(
  isTrusted: boolean,
  controller: CloseQuiescenceController | null,
): boolean {
  const inlineAiPending = isInlineAiPending();
  const discardAllowed =
    isTrusted && controller?.allowDiscardUnload(!inlineAiPending);
  return inlineAiPending || (!discardAllowed && hasUnresolvedEditorChanges());
}

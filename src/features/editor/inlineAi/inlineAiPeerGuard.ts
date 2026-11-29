import type { Editor } from "@tiptap/core";
import type { EncodedDocumentKey } from "../document/documentKey";
import { getEditorDocumentKey } from "./editorDocumentRegistry";
import { useInlineAiStore } from "./inlineAiStore";

type InlineAiOwner = Pick<
  ReturnType<typeof useInlineAiStore.getState>,
  "status" | "activeEditor" | "activeDocumentKey"
>;

export function isInlineAiPeerLocked(
  ai: InlineAiOwner,
  editor: Editor | null | undefined,
  documentKey: EncodedDocumentKey | null,
): boolean {
  return (
    ai.status !== "idle" &&
    ai.activeEditor !== null &&
    ai.activeEditor !== editor &&
    documentKey !== null &&
    documentKey === ai.activeDocumentKey
  );
}

export function isEditorLockedByInlineAiPeer(
  editor: Editor | null | undefined,
  ai = useInlineAiStore.getState(),
): boolean {
  return isInlineAiPeerLocked(ai, editor, getEditorDocumentKey(editor));
}

export function peerPersistedBindingDisposition({
  currentVersion,
  incomingVersion,
  dirty,
  ownsInlineAiDiff,
}: {
  currentVersion: number | undefined;
  incomingVersion: number;
  dirty: boolean;
  ownsInlineAiDiff: boolean;
}): "ignore" | "defer" | "apply" {
  if (currentVersion === undefined || incomingVersion < currentVersion) {
    return "ignore";
  }
  if (ownsInlineAiDiff) return "defer";
  return dirty ? "ignore" : "apply";
}

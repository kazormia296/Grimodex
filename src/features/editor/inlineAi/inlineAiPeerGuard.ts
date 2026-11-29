import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import {
  documentKeyForEditor,
  encodeDocumentKey,
  type EncodedDocumentKey,
} from "../document/documentKey";
import {
  getEditorDocumentKey,
  getSplitSceneEditors,
} from "./editorDocumentRegistry";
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

export function isUnplacedBeatEditingLocked(
  sceneId: string,
  ai = useInlineAiStore.getState(),
): boolean {
  const key = encodeDocumentKey(documentKeyForEditor("scene", sceneId));
  return (
    ai.status !== "idle" &&
    ai.activeDocumentKey === key &&
    getSplitSceneEditors(key).length > 1
  );
}

/** 未配置ビートの停止が解けるまで待つ（生成の結果を捨てないため）。 */
export function waitForUnplacedBeatUnlock(sceneId: string): Promise<void> {
  if (!isUnplacedBeatEditingLocked(sceneId)) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = useInlineAiStore.subscribe((ai) => {
      if (isUnplacedBeatEditingLocked(sceneId, ai)) return;
      unsubscribe();
      resolve();
    });
  });
}

export function blockUnplacedBeatEditing(sceneId: string): boolean {
  if (!isUnplacedBeatEditingLocked(sceneId)) return false;
  toast.info(i18next.t("inlineAi.unplacedBeatsLocked"));
  return true;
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

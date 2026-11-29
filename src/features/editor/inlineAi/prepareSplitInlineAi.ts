import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
import i18next from "i18next";
import { encodeDocumentKey, type DocumentKey } from "../document/documentKey";
import { saveDocument } from "../editorSaveRegistry";
import { useEditorSessionStore } from "../editorSessionStore";
import { isEditorComposing } from "../pendingForeshadowRefresh";
import { hasPendingOrFailedAutoSaveForDocument } from "@/hooks/useAutoSave";
import { getSplitSceneEditors } from "./editorDocumentRegistry";
import { useInlineAiStore } from "./inlineAiStore";

type StartFailure = "changed" | "busy" | "composition" | "save";

export function splitInlineAiStartFailure({
  sameDocument,
  idle,
  composing,
  dirty,
  pendingOrFailedAutoSave,
}: {
  sameDocument: boolean;
  idle: boolean;
  composing: boolean;
  dirty: boolean;
  pendingOrFailedAutoSave: boolean;
}): StartFailure | null {
  if (!sameDocument) return "changed";
  if (!idle) return "busy";
  if (composing) return "composition";
  if (dirty || pendingOrFailedAutoSave) return "save";
  return null;
}

export function notifySplitInlineAiFailure(reason: StartFailure): void {
  toast.error(i18next.t(`inlineAi.splitStartFailed.${reason}`));
}

export function needsSplitInlineAiPreparation(
  editor: Editor,
  key: DocumentKey | null | undefined,
): key is DocumentKey {
  if (!key) return false;
  const panes = getSplitSceneEditors(encodeDocumentKey(key));
  return panes.length > 1 && panes.includes(editor);
}

const MAX_RETRIES = 3;
const COMPOSITION_TIMEOUT_MS = 30_000;
const COMPOSITION_POLL_MS = 25;

export async function prepareSplitInlineAi(
  editor: Editor,
  key: DocumentKey,
  projectionIsCurrent: () => boolean,
  inputIsFresh: () => boolean,
  start: () => boolean,
): Promise<StartFailure | null> {
  const encoded = encodeDocumentKey(key);
  const current = () =>
    projectionIsCurrent() &&
    getSplitSceneEditors(encoded).includes(editor) &&
    editor.isEditable;
  const idle = () => useInlineAiStore.getState().status === "idle";
  const deadline = Date.now() + COMPOSITION_TIMEOUT_MS;
  let failure: StartFailure | null = null;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    while (getSplitSceneEditors(encoded).some(isEditorComposing)) {
      if (!current()) return "changed";
      if (!idle()) return "busy";
      if (Date.now() >= deadline) return "composition";
      await new Promise<void>((resolve) =>
        setTimeout(resolve, COMPOSITION_POLL_MS),
      );
    }
    if (!current()) return "changed";
    if (!idle()) return "busy";

    const panes = getSplitSceneEditors(encoded);
    const canSave = () =>
      current() &&
      idle() &&
      !getSplitSceneEditors(encoded).some(isEditorComposing);
    try {
      await saveDocument(key, canSave);
    } catch {
      return "save";
    }

    const livePanes = getSplitSceneEditors(encoded);
    if (!current()) return "changed";
    if (!inputIsFresh()) return "changed";
    failure = splitInlineAiStartFailure({
      sameDocument:
        panes.length === livePanes.length &&
        panes.every((pane) => livePanes.includes(pane)),
      idle: idle(),
      composing: livePanes.some(isEditorComposing),
      dirty: useEditorSessionStore.getState().isDocumentDirty(key),
      pendingOrFailedAutoSave: hasPendingOrFailedAutoSaveForDocument(key),
    });
    // Publish the owner before either pane can accept another input event.
    if (!failure) return start() ? null : "changed";
    if (failure === "busy") return failure;
  }
  return failure;
}

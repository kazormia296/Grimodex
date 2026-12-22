import type { Editor } from "@tiptap/core";
import { Fragment, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { toast } from "sonner";
import i18next from "i18next";
import { encodeDocumentKey, type DocumentKey } from "../document/documentKey";
import { saveDocument } from "../editorSaveRegistry";
import { useEditorSessionStore } from "../editorSessionStore";
import { isEditorComposing } from "../pendingForeshadowRefresh";
import { hasPendingOrFailedAutoSaveForDocument } from "@/hooks/useAutoSave";
import { getSplitSceneEditors } from "./editorDocumentRegistry";
import { useInlineAiStore } from "./inlineAiStore";
import type { EditorSendSnapshot } from "./sendWhenFresh";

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

function withoutForeshadowBaseVersions(node: ProseMirrorNode): ProseMirrorNode {
  const marks = node.marks.map((mark) =>
    (mark.type.name === "foreshadowSetup" ||
      mark.type.name === "foreshadowPayoff") &&
    mark.attrs.baseVersion !== null
      ? mark.type.create({ ...mark.attrs, baseVersion: null })
      : mark,
  );
  const normalized = marks.some((mark, index) => mark !== node.marks[index])
    ? node.mark(marks)
    : node;
  const children = node.children.map(withoutForeshadowBaseVersions);
  // 隣接する文字列に版だけの境界があれば、同じマークの文字列に戻す。
  return children.some((child, index) => child !== node.child(index))
    ? normalized.copy(Fragment.fromArray(children))
    : normalized;
}

export function areSplitInlineAiDocumentsEqual(
  doc: ProseMirrorNode,
  snapshot: ProseMirrorNode,
): boolean {
  return (
    doc.content.size === snapshot.content.size &&
    (doc.eq(snapshot) ||
      withoutForeshadowBaseVersions(doc).eq(
        withoutForeshadowBaseVersions(snapshot),
      ))
  );
}

export function isSplitInlineAiSnapshotCurrent(
  editor: Editor,
  snapshot: EditorSendSnapshot,
): boolean {
  const { doc, selection } = editor.state;
  const { from, to } = selection;
  return (
    from === snapshot.from &&
    to === snapshot.to &&
    areSplitInlineAiDocumentsEqual(doc, snapshot.doc)
  );
}

const MAX_RETRIES = 3;
const COMPOSITION_TIMEOUT_MS = 30_000;
const COMPOSITION_POLL_MS = 25;

export async function prepareSplitInlineAi(
  editor: Editor,
  key: DocumentKey,
  projectionIsCurrent: () => boolean,
  inputIsFresh: () => boolean,
  start: () => boolean | "deferred",
  beforeSave?: () => boolean | "deferred",
  onDirtyRecheck?: () => void,
): Promise<StartFailure | null> {
  const encoded = encodeDocumentKey(key);
  const current = () =>
    projectionIsCurrent() &&
    getSplitSceneEditors(encoded).includes(editor) &&
    editor.isEditable;
  const idle = () => useInlineAiStore.getState().status === "idle";
  const deadline = Date.now() + COMPOSITION_TIMEOUT_MS;
  let failure: StartFailure | null = null;

  let saved: Editor[] | undefined;
  const recheck = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
  for (let attempt = 0; attempt <= MAX_RETRIES; ) {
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

    const panes = saved ?? getSplitSceneEditors(encoded);
    const canSave = () =>
      current() &&
      idle() &&
      !getSplitSceneEditors(encoded).some(isEditorComposing);
    const ready = saved ? true : beforeSave?.();
    if (ready === false) return null;
    if (ready === "deferred") {
      await recheck();
      if (!current() || !inputIsFresh()) return "changed";
      continue;
    }
    try {
      if (!saved) await saveDocument(key, canSave);
    } catch {
      return "save";
    }

    const livePanes = getSplitSceneEditors(encoded);
    if (!current()) return "changed";
    if (!inputIsFresh()) return "changed";
    const dirty = useEditorSessionStore.getState().isDocumentDirty(key);
    failure = splitInlineAiStartFailure({
      sameDocument:
        panes.length === livePanes.length &&
        panes.every((pane) => livePanes.includes(pane)),
      idle: idle(),
      composing: livePanes.some(isEditorComposing),
      dirty,
      pendingOrFailedAutoSave: hasPendingOrFailedAutoSaveForDocument(key),
    });
    // Publish the owner before either pane can accept another input event.
    if (!failure) {
      const result = start();
      if (result !== "deferred") return result ? null : "changed";
      // 保持の解放待ちは保存済みの両面を再照合するだけ。保存の試行には数えない。
      saved = panes;
      await recheck();
      continue;
    }
    if (saved && failure === "save" && dirty) onDirtyRecheck?.();
    if (failure === "busy" || (saved && failure === "save")) return failure;
    saved = undefined;
    attempt++;
  }
  return failure;
}

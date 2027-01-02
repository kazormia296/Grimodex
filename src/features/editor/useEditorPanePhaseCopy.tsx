import { useLayoutEffect, useState } from "react";
import type { Editor } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import {
  PhaseCopyHint,
  PhaseCopyNotice,
} from "@/features/codex/components/PhaseCopyNotice";
import { isPhaseInputKey } from "@/features/codex/components/usePhaseCopyGate";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { resolveRetiringEditorSave, type AutoSave } from "@/hooks/useAutoSave";
import type { DocumentKey, EditorInstanceId } from "./document/documentKey";
import { forgetReloadBody } from "./document/reloadGuard";
import type { EditorDocumentSession } from "./document/useEditorDocumentSession";
import { setEditorContentFreshHistory } from "./editorDocumentLoad";
import {
  clearRetainedEditorRecoveryDraft,
  retainedDraftFor,
} from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import {
  pendingPhaseCopy,
  phaseBodyCopy,
  phaseCopyPlugin,
} from "./phaseBodyCopy";

export function useEditorPanePhaseCopy(
  editor: Editor | null,
  key: DocumentKey | null,
  isCurrent: (key: DocumentKey) => boolean,
  instanceId: EditorInstanceId,
  { mutationGate, setDirtyRef }: EditorDocumentSession,
  schedule: AutoSave["schedule"],
) {
  const pending = pendingPhaseCopy(key);
  const [open, setOpen] = useState<DocumentKey | null>(null);
  useLayoutEffect(() => {
    if (!editor || !key || !pending) return;
    const ask = () => {
      if (!editor.view.composing) setOpen(key);
    };
    const block = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (
        event.type !== "compositionstart" &&
        !(event as InputEvent).isComposing
      )
        ask();
    };
    const onKey = (event: KeyboardEvent) => {
      if (isPhaseInputKey(event)) block(event);
    };
    const dom = editor.view.dom;
    // 読む時も本文を表示し、キーボードから選択へ進めるようにする。
    editor.registerPlugin(
      new Plugin({
        key: phaseCopyPlugin,
        state: { init: () => ask, apply: () => ask },
        props: { editable: () => false, attributes: { tabindex: "0" } },
      }),
    );
    const inputs = ["beforeinput", "paste", "drop", "compositionstart"];
    for (const event of inputs) dom.addEventListener(event, block, true);
    dom.addEventListener("keydown", onKey, true);
    dom.addEventListener("click", ask);
    if (pending.draft) ask();
    return () => {
      if (!editor.isDestroyed) editor.unregisterPlugin(phaseCopyPlugin);
      for (const event of inputs) dom.removeEventListener(event, block, true);
      dom.removeEventListener("keydown", onKey, true);
      dom.removeEventListener("click", ask);
    };
  }, [editor, key, pending]);

  if (!editor || !key || !pending) return null;
  const focusBody = () => {
    if (isCurrent(key) && !editor.isDestroyed && editor.isEditable)
      editor.view.focus();
  };
  const choose = (choice: "copy" | "empty" | "cancel") => {
    setOpen(null);
    if (
      choice === "cancel" ||
      !isCurrent(key) ||
      pendingPhaseCopy(key) !== pending
    )
      return;
    const draft = pending.draft;
    if (draft && retainedDraftFor(key, draft.base.scope) !== draft) return;
    const savedBody = choice === "empty" ? pending.savedBody : undefined;
    if (!savedBody && !schedule()) return;
    if (choice === "empty") {
      mutationGate.runProgrammatic(() =>
        setEditorContentFreshHistory(editor, savedBody ?? "", {
          emitUpdate: false,
        }),
      );
      if (savedBody ? !editor.state.doc.eq(savedBody) : !editor.isEmpty) return;
      // 退避元を取り出すまでに確定した上書きには、空の本文を書かない。
      if (savedBody) {
        phaseBodyCopy.delete(key);
        return focusBody;
      }
    } else if (pending.restored) {
      mutationGate.commitLoad(pending.restored);
    }
    phaseBodyCopy.set(key, "chosen");
    forgetReloadBody(mutationGate);
    mutationGate.markEdited();
    setDirtyRef.current(true);
    useEditorSessionStore.getState().setDocumentDirty(key, true, instanceId);
    if (draft && choice === "copy") {
      if (clearRetainedEditorRecoveryDraft(key, draft.instanceId)) {
        resolveRetiringEditorSave(key, draft.instanceId);
      }
      // 継承した本文の版の照合は、写す選択とは別に行う。
      notifySameRendererDocumentWrite(key, {
        domain: "codex",
        opType: "codex.update",
      });
    }
    return focusBody;
  };
  return (
    <>
      <PhaseCopyHint onClick={() => setOpen(key)} />
      {open === key && <PhaseCopyNotice onChoose={choose} />}
    </>
  );
}

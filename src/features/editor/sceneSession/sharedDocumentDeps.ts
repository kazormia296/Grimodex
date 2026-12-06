import type { Editor } from "@tiptap/core";
import { history, redo, undo } from "@tiptap/pm/history";
import { Node } from "@tiptap/pm/model";
import { EditorState, Plugin, PluginKey, Selection } from "@tiptap/pm/state";
import { Mapping, ReplaceStep, Step, Transform } from "@tiptap/pm/transform";
import { BEAT_STREAM_META } from "@/features/editor/GeneratedProseBlockNode";
import { META_SKIP } from "@/features/editor/TrashBinCapturePlugin";
import type { SharedDocumentDeps } from "./sharedDocument";

/** `createSharedDocument` に渡す実行時の依存。値の束ねはここだけ（`sharedDocument.ts` は型だけ import する）。 */
export const sharedDocumentDeps: SharedDocumentDeps = {
  history,
  undo,
  redo,
  EditorState,
  Plugin,
  PluginKey,
  Selection,
  Node,
  Mapping,
  ReplaceStep,
  Step,
  Transform,
  BEAT_STREAM_META,
  META_SKIP,
};

/**
 * 同じ場面を 2 つの画面が出した時に、中継の本体を読み込む。
 * 本体は動的 import で別 chunk にし、依存は呼び手（この file）から渡す。
 */
export async function loadSharedDocument() {
  const { createSharedDocument } = await import("./sharedDocument");
  return (first: Editor, options?: { holdWhileComposing?: boolean }) =>
    createSharedDocument(first, sharedDocumentDeps, options);
}

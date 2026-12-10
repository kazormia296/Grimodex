import type { Editor } from "@tiptap/core";
import { history, redoDepth } from "@tiptap/pm/history";
import { Plugin, PluginKey } from "@tiptap/pm/state";

const key = new PluginKey<boolean>("proseRedoGuard");
const historyKey = history().spec.key!;

/** Block the old redo branch during the write and, on success, until an edit replaces it. */
export function blockProseRedo(editor: Editor): (() => void) | undefined {
  if (editor.isDestroyed || redoDepth(editor.state) === 0) return;
  if (key.get(editor.state)) editor.unregisterPlugin(key);
  const plugin = new Plugin<boolean>({
    key,
    state: {
      init: () => true,
      apply: (_tr, blocked, _old, state) => blocked && redoDepth(state) > 0,
    },
    filterTransaction: (tr, state) =>
      !key.getState(state) || tr.getMeta(historyKey)?.redo !== true,
  });
  editor.registerPlugin(plugin);
  return () => {
    if (!editor.isDestroyed && key.get(editor.state) === plugin) {
      editor.unregisterPlugin(key);
    }
  };
}

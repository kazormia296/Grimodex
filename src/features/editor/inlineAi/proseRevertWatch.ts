import type { Editor } from "@tiptap/core";

interface ProseRevertWatch {
  sceneId: string;
  stagingId: string;
  preContentJson: string;
  editor?: Editor;
}

const watches = new Map<string, ProseRevertWatch>();

export const proseRevertWatch = {
  arm(watch: ProseRevertWatch) {
    watches.set(watch.sceneId, watch);
  },
  get(sceneId: string) {
    return watches.get(sceneId);
  },
  consume(sceneId: string, contentJson: string) {
    const watch = watches.get(sceneId);
    watches.delete(sceneId);
    if (watch?.preContentJson === contentJson) return watch.stagingId;
  },
  clear(sceneId: string, editor?: Editor) {
    if (!editor || watches.get(sceneId)?.editor === editor)
      watches.delete(sceneId);
  },
  clearAll() {
    watches.clear();
  },
};

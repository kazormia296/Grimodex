import type { Editor } from "@tiptap/core";
import type { EncodedDocumentKey } from "../document/documentKey";
import type { GroupIndex, useTabStore } from "../tabStore";

const editorDocuments = new WeakMap<Editor, () => EncodedDocumentKey | null>();
const splitSceneEditors = new Map<Editor, () => boolean>();

export function registerEditorDocument(
  editor: Editor,
  getDocumentKey: () => EncodedDocumentKey | null,
  isDisplayedSplitScene?: () => boolean,
): () => void {
  editorDocuments.set(editor, getDocumentKey);
  if (isDisplayedSplitScene)
    splitSceneEditors.set(editor, isDisplayedSplitScene);
  else splitSceneEditors.delete(editor);
  return () => {
    if (editorDocuments.get(editor) === getDocumentKey) {
      editorDocuments.delete(editor);
      splitSceneEditors.delete(editor);
    }
  };
}

export function getSplitSceneEditors(key: EncodedDocumentKey): Editor[] {
  const editors: Editor[] = [];
  for (const [editor, isDisplayed] of splitSceneEditors) {
    if (
      !editor.isDestroyed &&
      getEditorDocumentKey(editor) === key &&
      isDisplayed()
    ) {
      editors.push(editor);
    }
  }
  return editors;
}

export function getEditorDocumentKey(
  editor: Editor | null | undefined,
): EncodedDocumentKey | null {
  return editor ? (editorDocuments.get(editor)?.() ?? null) : null;
}

/** 同じ本文を映す画面（分割の相手を含む）。自分の画面を先頭にする。 */
export function sameDocumentEditors(editor: Editor): Editor[] {
  const key = getEditorDocumentKey(editor);
  const peers = key ? getSplitSceneEditors(key) : [];
  return [editor, ...peers.filter((peer) => peer !== editor)];
}

type SceneTabs = Pick<
  ReturnType<typeof useTabStore.getState>,
  | "activeTabId"
  | "secondaryActiveTabId"
  | "secondaryGroupOpen"
  | "tabs"
  | "secondaryTabs"
>;

export function isSceneDisplayedInGroup(
  sceneId: string,
  group: GroupIndex,
  tabs: SceneTabs,
): boolean {
  const activeId = group === 0 ? tabs.activeTabId : tabs.secondaryActiveTabId;
  const groupTabs = group === 0 ? tabs.tabs : tabs.secondaryTabs;
  return (
    (group === 0 || tabs.secondaryGroupOpen) &&
    activeId === sceneId &&
    groupTabs.some(
      (tab) => tab.nodeId === sceneId && tab.contentType === "scene",
    )
  );
}

export function isSceneDisplayedInBothGroups(
  sceneId: string,
  tabs: SceneTabs,
): boolean {
  return (
    isSceneDisplayedInGroup(sceneId, 0, tabs) &&
    isSceneDisplayedInGroup(sceneId, 1, tabs)
  );
}

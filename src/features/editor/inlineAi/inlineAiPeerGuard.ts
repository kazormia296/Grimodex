import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { createEditorInputScopeKey } from "../editorInputReady";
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
import { getStagedProsePreview } from "./stagedProsePreview";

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

/** インライン AI がこの画面、または同じ本文の別の画面で生成中・差分表示中か。 */
export function isEditorBusyWithInlineAi(
  editor: Editor | null | undefined,
  ai = useInlineAiStore.getState(),
): boolean {
  return (
    (ai.status !== "idle" && !!editor && ai.activeEditor === editor) ||
    isEditorLockedByInlineAiPeer(editor, ai)
  );
}

export function gridBeatScope() {
  const workspace = getCurrentWorkspaceIdentity();
  return createEditorInputScopeKey({
    projectId: getCurrentProjectId(),
    workspacePath: workspace?.path ?? null,
    workspaceOpenRevision: workspace?.openRevision ?? 0,
  });
}

export function blockGridBeatEditing(sceneId: string) {
  const ai = useInlineAiStore.getState();
  if (ai.status === "idle" || !ai.projectionKey) return false;
  try {
    // Linear は分割登録しないため、投影 [scope, 本文キー, reloadNonce] を使う。
    const [scope, linearKey] = JSON.parse(ai.projectionKey) as unknown[];
    const key = encodeDocumentKey(documentKeyForEditor("scene", sceneId));
    const owner = ai.activeDocumentKey ?? linearKey;
    if (scope !== gridBeatScope() || owner !== key) return false;
  } catch {
    return false;
  }
  toast.info(i18next.t("inlineAi.gridBeatLocked"));
  return true;
}

export function isUnplacedBeatEditingLocked(
  sceneId: string,
  ai = useInlineAiStore.getState(),
): boolean {
  const key = encodeDocumentKey(documentKeyForEditor("scene", sceneId));
  return (
    ai.status !== "idle" &&
    ai.activeDocumentKey === key &&
    (getSplitSceneEditors(key).length > 1 ||
      // 本文の提案の差分は読み直しで終わることがあり、保存していない欄の編集が失われる。
      (ai.activeEditor !== null &&
        getStagedProsePreview(ai.activeEditor, ai.sessionId) !== undefined))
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

import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { debugLog, errorDetail } from "@/lib/debugLog";
import {
  isGridBeatMutationRunning,
  runGridBeatMutation,
} from "./beat/gridBeatMutationQueue";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import type { DocumentKey } from "./document/documentKey";
import { draftScope, registeredEditorInstances } from "./editorSaveRegistry";
import { hasWrittenBeats } from "./sceneVersionHandoff";

export function readSceneBeatsDoc(sceneId: string) {
  return JSON.stringify(useUnplacedBeatsStore.getState().getBeats(sceneId));
}

/** 退役保存で確定した列を、受け手の未保存の編集を守って反映する。 */
export function syncRetiredSceneBeats(key: DocumentKey, writtenDoc: string) {
  const sceneId = key.id;
  function sync() {
    if (hasWrittenBeats(sceneId, writtenDoc)) return;
    const action = notifySameRendererDocumentWrite(
      key,
      { domain: "tree", opType: "scene.retired-save" },
      registeredEditorInstances(sceneId).size === 0
        ? { inlineAiPending: false }
        : undefined,
    );
    if (action === "reload") {
      useUnplacedBeatsStore
        .getState()
        .setBeats(sceneId, JSON.parse(writtenDoc), "load");
    }
  }

  if (!isGridBeatMutationRunning(sceneId)) return sync();
  // Grid が巻き戻す前に合わせない。待つのは反映だけで、退役保存は完了させる。
  const scope = draftScope(getCurrentProjectId());
  void runGridBeatMutation(sceneId, async () => {
    if (scope === draftScope(getCurrentProjectId())) sync();
  }).catch((error: unknown) => {
    debugLog.error("Editor", "retired beat sync failed", errorDetail(error));
  });
}

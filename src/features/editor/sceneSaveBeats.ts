import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { RETIRED_SAVE_OP_TYPE } from "@/features/concurrency/externalWriteStore";
import { isGridBeatMutationRunning } from "./beat/gridBeatMutationQueue";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import type { DocumentKey } from "./document/documentKey";
import { registeredEditorInstances } from "./editorSaveRegistry";
import { hasWrittenBeats } from "./sceneVersionHandoff";

export function readSceneBeatsDoc(sceneId: string) {
  return JSON.stringify(useUnplacedBeatsStore.getState().getBeats(sceneId));
}

/** 退役保存で確定した列を、受け手の未保存の編集を守って反映する。 */
export function syncRetiredSceneBeats(key: DocumentKey, writtenDoc: string) {
  const sceneId = key.id;
  // Grid の後に控えを反映すると、成功した追加まで巻き戻してしまう。
  if (isGridBeatMutationRunning(sceneId)) return;
  if (hasWrittenBeats(sceneId, writtenDoc)) return;
  const action = notifySameRendererDocumentWrite(
    key,
    { domain: "tree", opType: RETIRED_SAVE_OP_TYPE },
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

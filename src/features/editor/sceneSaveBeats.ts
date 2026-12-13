import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { RETIRED_SAVE_OP_TYPE } from "@/features/concurrency/externalWriteStore";
import { isGridBeatMutationRunning } from "./beat/gridBeatMutationQueue";
import {
  unplacedBeatsLoadedMark,
  useUnplacedBeatsStore,
} from "./beat/unplacedBeatsStore";
import type { DocumentKey } from "./document/documentKey";
import { registeredEditorInstances } from "./editorSaveRegistry";
import { hasWrittenBeats } from "./sceneVersionHandoff";

export function readSceneBeatsDoc(sceneId: string) {
  return JSON.stringify(useUnplacedBeatsStore.getState().getBeats(sceneId));
}

export type RetiredBeats = { doc: string; mark: symbol | undefined };
export type RetiredBeatsWrite = { doc: string; mark: symbol };

/** Grid が仮に書いた列は、失敗時に巻き戻るので控えない。 */
export function captureRetiredBeats(sceneId: string): RetiredBeats | undefined {
  if (isGridBeatMutationRunning(sceneId)) return undefined;
  return {
    doc: readSceneBeatsDoc(sceneId),
    mark: unplacedBeatsLoadedMark(sceneId),
  };
}

/** 離脱後の読込みで DB の列に戻り、まだ誰も触っていない時だけ控えを書く。 */
export function retiredBeatsToWrite(
  sceneId: string,
  retired: RetiredBeats | undefined,
): RetiredBeatsWrite | undefined {
  const mark = unplacedBeatsLoadedMark(sceneId);
  if (!retired || !mark || mark === retired.mark) return undefined;
  return { doc: retired.doc, mark };
}

/** 控えを書いた保存の成功後に、受け手の未保存の編集を守って置き場を合わせる。 */
export function syncRetiredSceneBeats(
  key: DocumentKey,
  written: RetiredBeatsWrite,
) {
  const sceneId = key.id;
  if (hasWrittenBeats(sceneId, written.doc)) return;
  const action = notifySameRendererDocumentWrite(
    key,
    { domain: "tree", opType: RETIRED_SAVE_OP_TYPE },
    registeredEditorInstances(sceneId).size === 0
      ? { inlineAiPending: false }
      : undefined,
  );
  if (action !== "reload") return;
  if (unplacedBeatsLoadedMark(sceneId) !== written.mark) return;
  useUnplacedBeatsStore
    .getState()
    .setBeats(sceneId, JSON.parse(written.doc), "load");
}

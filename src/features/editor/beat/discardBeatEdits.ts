import {
  documentIdFromKey,
  type DocumentKey,
  type EditorInstanceId,
} from "@/features/editor/document/documentKey";
import { currentDocumentMutationSettled } from "@/features/editor/document/documentSaveCoordinator";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { loadSceneFull } from "@/features/tree/api";
import {
  hasRetiringSave,
  resolveRetiringEditorSave,
  subscribeAutoSaveUnsavedState,
} from "@/hooks/useAutoSave";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { getUnplacedBeatBasis, runningBodySave } from "./unplacedBeatBasis";
import {
  discardBeatEdits,
  keepBeatsThroughLoad,
  loadUnplacedBeatDoc,
} from "./unplacedBeatLoad";
import { toInlineBeats } from "./inlineBeatContent";
import {
  allowBeatDiscard,
  type UnplacedBeat,
  useUnplacedBeatsStore,
} from "./unplacedBeatsStore";

/**
 * 「保存せずに閉じる」で、その場面に未保存の画面がもう無ければ、未配置の列の編集も捨てる。置き場は場面で
 * 共有するので、別の画面が未保存の間は捨てない。走っている保存は止まらないので、本文と列のどちらが DB に
 * 入ったかが決まってから捨てる。
 */
export function discardBeatEditsOnClose(
  key: DocumentKey,
  instanceId: EditorInstanceId,
): void {
  if (key.kind !== "tree") return;
  const sceneId = documentIdFromKey(key);
  const isShared = () => useEditorSessionStore.getState().isDocumentDirty(key);
  const running = runningSave(key, sceneId);
  if (!isShared()) {
    if (!running) return discardBeatEdits(sceneId);
    allowBeatDiscard(sceneId);
  }
  if (!running) return;
  discardAfterSave(key, instanceId, sceneId, isShared).catch(
    (error: unknown) => {
      // 次の読込みが、許しのある列を DB の列で置き換える。
      debugLog.error("discardBeatEdits", sceneId, errorDetail(error));
    },
  );
}

async function discardAfterSave(
  key: DocumentKey,
  instanceId: EditorInstanceId,
  sceneId: string,
  isShared: () => boolean,
): Promise<void> {
  const rows = () => useUnplacedBeatsStore.getState().sceneBeats[sceneId] ?? [];
  const closed = { rows: rows(), basis: getUnplacedBeatBasis(sceneId) };
  // 閉じた後に足した行（生成・Grid の追加）は捨てる編集に入れず、読み直しの間も残す。
  const addedSinceClose = () =>
    rows().filter(({ id }) => !closed.rows.some((row) => row.id === id));
  // 閉じた時点の行が、変わったり消えたり並べ替えられていたら、黙って置き換えない（残す）。
  // 読み直した画面が読込み中に打った字を、結果の後に捨てないため。足された行だけを許す。
  const onlyAdded = () => {
    const kept = rows().filter(({ id }) =>
      closed.rows.some((row) => row.id === id),
    );
    return (
      kept.length === closed.rows.length &&
      kept.every((row, index) => row === closed.rows[index])
    );
  };
  for (let save = runningSave(key, sceneId); save; ) {
    await save;
    save = runningSave(key, sceneId);
  }
  // 捨てた画面の保存が失敗していても、後で書き直さない。
  resolveRetiringEditorSave(key, instanceId);
  // 別の画面が未保存の間は捨てない。
  if (isShared()) return;
  if (!onlyAdded()) return restoreMissingBeats(sceneId, closed.rows, isShared);
  // 結果が決まった後に列を読み直す。書けた時は書いた列（基点）に、失敗した時は DB の列に揃える。
  // 閉じた後に足した行は残し、捨てる編集（閉じた画面の本文から列へ戻すはずの字）だけを外す。
  if (getUnplacedBeatBasis(sceneId) !== closed.basis) {
    return keepAddedWhile(addedSinceClose, () => discardBeatEdits(sceneId));
  }
  const { version, unplacedBeatsDoc } = await loadSceneFull(sceneId);
  if (isShared() || !onlyAdded()) return;
  allowBeatDiscard(sceneId);
  keepAddedWhile(addedSinceClose, () =>
    loadUnplacedBeatDoc(sceneId, version, unplacedBeatsDoc),
  );
}

/**
 * 閉じた後に画面の列が変わっていた時は、置き換えずに、捨てた画面の本文から列へ戻るはずの字だけを足す。
 * DB にあり、閉じた時にも手元になかった行（本文へ置いたビート）が対象。変わった行や消した行は触らない。
 */
async function restoreMissingBeats(
  sceneId: string,
  closedRows: readonly { id: string }[],
  isShared: () => boolean,
): Promise<void> {
  const { unplacedBeatsDoc } = await loadSceneFull(sceneId);
  // 読んでいる間に別の画面が未保存になったら、戻さない。
  if (isShared()) return;
  const saved = JSON.parse(unplacedBeatsDoc) as unknown;
  if (!Array.isArray(saved)) return;
  const current = useUnplacedBeatsStore.getState().sceneBeats[sceneId] ?? [];
  const readable = saved.filter(
    (beat): beat is UnplacedBeat =>
      beat != null &&
      typeof beat === "object" &&
      typeof (beat as { id?: unknown }).id === "string",
  );
  // 行ごとに直す。1 行が壊れていても、ほかの行は戻す。壊れた行は記録して飛ばす。
  const missing = readable
    .filter(
      ({ id }) =>
        !closedRows.some((row) => row.id === id) &&
        !current.some((row) => row.id === id),
    )
    .flatMap((beat) => {
      try {
        return toInlineBeats([beat]);
      } catch (error) {
        debugLog.error("restoreMissingBeats", sceneId, errorDetail(error));
        return [];
      }
    });
  if (missing.length === 0) return;
  useUnplacedBeatsStore
    .getState()
    .setBeats(sceneId, [...current, ...missing], "load");
}

/** 読み直しの間、残す行を登録する。読み直しが終わったら登録を外す。 */
function keepAddedWhile(added: () => { id: string }[], write: () => void) {
  const release = keepBeatsThroughLoad(added());
  try {
    write();
  } finally {
    release();
  }
}

/** 閉じた画面の保存か、走っている本文の保存の、結果が決まるまで待つ。無ければ null。 */
function runningSave(
  key: DocumentKey,
  sceneId: string,
): Promise<unknown> | null {
  // 閉じた後に要求された保存も、文書の保存の順番の末尾に並んでいる。その末尾まで待つ。
  // 待っていない保存が後で走ると、捨てた字を書き戻した列と本文が一緒に入るため。
  const queued = currentDocumentMutationSettled(key);
  if (queued) return queued;
  if (!hasRetiringSave(key)) return runningBodySave(sceneId);
  return new Promise<void>((resolve) => {
    const stop = subscribeAutoSaveUnsavedState(() => {
      if (hasRetiringSave(key)) return;
      stop();
      resolve();
    });
  });
}

// 版の復元が、結び付けた場面の file を扱う所。
import * as mountApi from "./api";
import { isKnownDiskContent, rememberDiskContent } from "./diskContentBaseline";
import { hasReloadConflict } from "./externalRootStore";
import { isSameBody } from "./mountManager";
import { parseSourceUri } from "./sourceUri";
import { flushWriteBacksForScenes, scheduleWriteBack } from "./writeBack";

/**
 * 復元で上書きしてよければ、確かめた file の内容を返す。競合の回答待ちか、file が
 * 外で変わっていれば null。
 */
export async function readOverwritableSceneFile(
  sceneId: string,
  sourceUri: string,
  persisted: string,
): Promise<string | null> {
  const parsed = parseSourceUri(sourceUri);
  if (!parsed || hasReloadConflict(sceneId)) return null;
  const disk = await mountApi.readExternalFile(parsed.rootId, parsed.relPath);
  if (isKnownDiskContent(sceneId, sourceUri, disk)) return disk;
  if (!isSameBody(persisted, disk)) return null;
  // 書き込みに失敗しても、再走査がこの内容で復元を戻さないようにする。
  rememberDiskContent(sceneId, sourceUri, disk);
  return disk;
}

/**
 * 確かめた後に外が変えていれば書かずに失敗する。書き込みに失敗した下書きは書き戻しの
 * 失敗の置き場に残り、終了や切替で書き直される。
 */
export async function writeRestoredSceneFile(
  sceneId: string,
  sourceUri: string,
  pmJson: string,
  checked: string,
): Promise<void> {
  const parsed = parseSourceUri(sourceUri)!;
  const now = await mountApi.readExternalFile(parsed.rootId, parsed.relPath);
  if (now !== checked) {
    throw new Error("The external file changed during the restore");
  }
  scheduleWriteBack(sceneId, sourceUri, pmJson);
  await flushWriteBacksForScenes([sceneId]);
}

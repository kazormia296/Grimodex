// 改名の反映で、結び付けた場面の file を扱う所。
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { isFileBackedNode } from "@/features/external-mount/externalRootStore";
import {
  readOverwritableSceneFile,
  writeRestoredSceneFile,
} from "@/features/external-mount/sceneFileRestore";
import { flushWriteBacksForScenes } from "@/features/external-mount/writeBack";
import { useTreeStore } from "@/features/tree/treeStore";
import type { RenameSourceText } from "./detectOccurrences";

type SceneValue = { kind: string; refId: string; value: string };

const nodeOf = (id: string) =>
  useTreeStore.getState().nodes.find((n) => n.id === id);

const bodiesOf = (updates: readonly SceneValue[]) =>
  new Map(
    updates
      .filter((u) => u.kind === "scene-body")
      .map((u) => [u.refId, u.value]),
  );

function report(key: "fileChanged" | "fileNotWritten", sceneIds: string[]) {
  if (sceneIds.length === 0) return;
  const titles = sceneIds.map((id) => nodeOf(id)?.title ?? id).join(" / ");
  toast.error(i18next.t(`codex.rename.${key}`, { titles }));
}

/** 結び付けた場面の file が、今の DB の本文から変わっていないかを確かめる。 */
async function check(current: ReadonlyMap<string, string>) {
  const checked = new Map<string, string>();
  const blocked: string[] = [];
  for (const [sceneId, body] of current) {
    const uri = nodeOf(sceneId)?.sourceUri;
    if (!isFileBackedNode(uri)) continue;
    try {
      await flushWriteBacksForScenes([sceneId]);
      const disk = await readOverwritableSceneFile(sceneId, uri!, body);
      if (disk === null) blocked.push(sceneId);
      else checked.set(sceneId, disk);
    } catch {
      blocked.push(sceneId);
    }
  }
  return { checked, blocked };
}

/** file が外と食い違う場面を、反映の対象から外して知らせる。 */
export async function dropChangedSceneFiles(
  groups: Map<string, { source: RenameSourceText }>,
): Promise<void> {
  const current = [...groups.values()].map(({ source }) => ({
    kind: source.kind,
    refId: source.refId,
    value: source.rawContent ?? "",
  }));
  const { blocked } = await check(bodiesOf(current));
  for (const [key, { source }] of groups) {
    if (source.kind === "scene-body" && blocked.includes(source.refId)) {
      groups.delete(key);
    }
  }
  report("fileChanged", blocked);
}

/** DB の書換え（commit）の後で、結び付けた場面の file にも書く。 */
export async function withSceneFiles<T>(
  current: readonly SceneValue[],
  next: readonly SceneValue[],
  commit: () => Promise<T>,
): Promise<T> {
  const { checked, blocked } = await check(bodiesOf(current));
  const result = await commit();
  for (const [sceneId, body] of bodiesOf(next)) {
    const disk = checked.get(sceneId);
    if (disk === undefined) continue;
    try {
      const uri = nodeOf(sceneId)!.sourceUri!;
      await writeRestoredSceneFile(sceneId, uri, body, disk);
    } catch {
      blocked.push(sceneId);
    }
  }
  report("fileNotWritten", blocked);
  return result;
}

import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { treeNodes } from "@/db/schema";

export interface RescanSceneRevision {
  version: number;
  updatedAt: string;
}

/** 照合の直前に読む。走査の初めに読んだ本文は、途中の保存で古くなる。 */
export async function readRescanScene(
  sceneId: string,
): Promise<(RescanSceneRevision & { content: string }) | undefined> {
  const [row] = await db
    .select({
      content: treeNodes.content,
      version: treeNodes.version,
      updatedAt: treeNodes.updatedAt,
    })
    .from(treeNodes)
    .where(eq(treeNodes.id, sceneId));
  return row;
}

/** 行を書いた後の確認用。本文は読まない。 */
export async function readRescanRevision(
  sceneId: string,
): Promise<RescanSceneRevision | undefined> {
  const [row] = await db
    .select({ version: treeNodes.version, updatedAt: treeNodes.updatedAt })
    .from(treeNodes)
    .where(eq(treeNodes.id, sceneId));
  return row;
}

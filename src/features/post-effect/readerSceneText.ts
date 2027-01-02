import { eq } from "drizzle-orm";
import i18next from "i18next";
import { db } from "@/db/client";
import { treeNodes } from "@/db/schema";
import { prosemirrorToText } from "@/lib/prosemirror";
import {
  UnreadableSceneBodyError,
  withoutSceneBeats,
} from "@/lib/withoutSceneBeats";

/** 誤字・疑似コメント用。読めない場面 (null) と本文が空の場面を区別する。 */
export async function readReaderSceneText(
  sceneId: string,
): Promise<string | null> {
  const rows = await db
    .select({ content: treeNodes.content })
    .from(treeNodes)
    .where(eq(treeNodes.id, sceneId));
  if (!rows[0]) return "";
  const content = rows[0].content ?? "{}";
  let body: string;
  try {
    body = await withoutSceneBeats(content);
  } catch (error) {
    if (!(error instanceof UnreadableSceneBodyError)) throw error;
    return null;
  }
  return prosemirrorToText(body);
}

export async function requireReaderSceneText(sceneId: string): Promise<string> {
  const text = await readReaderSceneText(sceneId);
  if (text === null) throw new Error(i18next.t("common.unreadableScene"));
  return text;
}

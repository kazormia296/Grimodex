import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { codexEntries } from "@/db/schema";

/** 送信時の照合に必要な名前だけを、その都度読み直す。 */
export async function readMentionNames(projectId: string, ids: string[]) {
  return db
    .select({ id: codexEntries.id, name: codexEntries.name })
    .from(codexEntries)
    .where(
      and(eq(codexEntries.projectId, projectId), inArray(codexEntries.id, ids)),
    );
}

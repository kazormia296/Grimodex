// 読み取りだけの口。抽出側（境界の検査の対象）が、書込みを含む api を import せずに使う。
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { foreshadows, foreshadowSetups } from "@/db/schema";
import { invoke } from "@/lib/tauri";

function isTauriRuntime(): boolean {
  if (typeof window === "undefined") return false;
  return "__TAURI_INTERNALS__" in window || "grimodex" in window;
}

/** 回収済みを含む全件の伏線 wire（`{foreshadows, setups}`）。共有 core が tool の結果を組み立てる。 */
export async function readForeshadowListWithLabelsWire(
  projectId: string,
): Promise<unknown> {
  if (isTauriRuntime()) {
    return invoke("foreshadow_list_with_labels", { projectId });
  }

  const rows = await db
    .select()
    .from(foreshadows)
    .where(
      and(
        eq(foreshadows.projectId, projectId),
        eq(foreshadows.abandoned, false),
      ),
    );
  if (rows.length === 0) return { foreshadows: [], setups: [] };

  const setups = await db
    .select({
      foreshadowId: foreshadowSetups.foreshadowId,
      sceneId: foreshadowSetups.sceneId,
      isOrphan: foreshadowSetups.isOrphan,
      strength: foreshadowSetups.strength,
      aiStrength: foreshadowSetups.aiStrength,
      aiReasoning: foreshadowSetups.aiReasoning,
    })
    .from(foreshadowSetups)
    .where(
      inArray(
        foreshadowSetups.foreshadowId,
        rows.map((r) => r.id),
      ),
    );
  return { foreshadows: rows, setups };
}

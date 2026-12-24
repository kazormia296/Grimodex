import { visibleCodexForAi } from "@/features/codex/context/codexHiddenFromAi";
import {
  pendingBeatCodexMentionIds,
  type PendingBeatsSource,
} from "./pendingBeatsContext";

/**
 * 予定ビートの Codex の言及に出す名前を、見せてよい項目の今の名前だけにする。判定は
 * `visibleCodexForAi`。判定が失敗した時は名前を 1 つも出さない（空の表を返す）。
 */
export async function visiblePendingBeatNames(
  source: PendingBeatsSource,
  codexEntries: readonly { id: string; name: string }[],
  scope: { projectId: string | null; sceneId: string | null },
): Promise<ReadonlyMap<string, string>> {
  const ids = pendingBeatCodexMentionIds(source);
  if (ids.length === 0) return new Map();
  let allowed: ReadonlySet<string>;
  try {
    allowed = new Set((await visibleCodexForAi(ids, scope)).ids);
  } catch {
    return new Map();
  }
  const names = new Map<string, string>();
  for (const entry of codexEntries) {
    if (allowed.has(entry.id) && entry.name) names.set(entry.id, entry.name);
  }
  return names;
}

import { replaceMentionSpansInHtml } from "@/../electron/shared/readDomain/lib/codexMentionSpans";
import { visibleCodexForAi } from "./codexHiddenFromAi";
import { codexMentionText } from "./codexMentionText";

export { mentionIdsInHtml } from "@/../electron/shared/readDomain/lib/codexMentionSpans";

/** 同じ文脈の言及をまとめて判定し、対象の全場面で見せられる名前だけを採る。 */
export async function visibleMentionNames(
  ids: readonly string[],
  entries: readonly { id: string; name: string }[],
  projectId: string | null,
  sceneIds: readonly (string | null)[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (!ids.length) return names;
  const unique = [...new Set(ids)];
  const allowed = new Set(unique);
  try {
    for (const sceneId of sceneIds.length ? sceneIds : [null]) {
      const visible = await visibleCodexForAi(unique, { projectId, sceneId });
      const current = new Set(visible.ids);
      for (const id of allowed) if (!current.has(id)) allowed.delete(id);
    }
  } catch {
    return names;
  }
  for (const { id, name } of entries) if (allowed.has(id)) names.set(id, name);
  return names;
}

export function intentForAi(
  intent: string,
  names: ReadonlyMap<string, string>,
): string {
  return replaceMentionSpansInHtml(
    intent,
    (id) => codexMentionText(id ?? "", names),
    { dropSemanticLinks: true },
  );
}

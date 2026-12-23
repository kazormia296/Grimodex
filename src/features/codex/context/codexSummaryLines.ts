import { summaryPlain } from "@/../electron/shared/summaryDocument";

const CODEX_SUMMARIES_LIMIT = 3000;

export interface CodexSummarySources {
  summaries: ReadonlyMap<string, string>;
  /** `summaries` のうち、基本設定が非公開で Phase の解除から出た文の項目 ID。 */
  released?: ReadonlySet<string>;
  /**
   * 送信の文に名前を出した言及の Codex の項目 ID。名前だけを出した項目は、ここで確かめれば足りる
   * （送る文は `summaries` のものだけ）。
   */
  mentionIds?: readonly string[];
  projectId?: string | null;
  sceneId?: string | null;
}

/** インライン AI とビートで共通の要約行。Phase 解決後の平文を優先する。 */
export function buildCodexSummaries(
  matchedIds: readonly string[],
  entries: ReadonlyArray<{ id: string; name: string; summary: string | null }>,
  resolvedSummaries?: ReadonlyMap<string, string | null>,
  included?: Map<string, string>,
): string {
  if (matchedIds.length === 0) return "";
  const idSet = new Set(matchedIds);
  const lines: string[] = [];
  let total = 0;
  for (const entry of entries) {
    if (!idSet.has(entry.id)) continue;
    const summary = (
      resolvedSummaries?.has(entry.id)
        ? (resolvedSummaries.get(entry.id) ?? "")
        : summaryPlain(entry.summary ?? "")
    ).trim();
    if (!summary) continue;
    const line = `- ${entry.name}: ${summary}`;
    if (total + line.length + 1 > CODEX_SUMMARIES_LIMIT) break;
    lines.push(line);
    included?.set(entry.id, summary);
    total += line.length + 1;
  }
  return lines.join("\n");
}

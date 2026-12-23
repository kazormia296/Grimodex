import { summaryPlain } from "@/../electron/shared/summaryDocument";

const CODEX_SUMMARIES_LIMIT = 3000;

/** インライン AI とビートで共通の要約行。Phase 解決後の平文を優先する。 */
export function buildCodexSummaries(
  matchedIds: readonly string[],
  entries: ReadonlyArray<{ id: string; name: string; summary: string | null }>,
  resolvedSummaries?: ReadonlyMap<string, string | null>,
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
    total += line.length + 1;
  }
  return lines.join("\n");
}

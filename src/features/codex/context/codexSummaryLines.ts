import { summaryLineForAi } from "@/../electron/shared/summaryReadSafety";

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
  /** 要約の行を作った時の言語。読めない概要の印を、照合でも同じ文にする。 */
  lang?: string | null;
  projectId?: string | null;
  sceneId?: string | null;
}

/** インライン AI とビートで共通の要約行。Phase 解決後の平文を優先し、読めない概要は印にする。 */
export function buildCodexSummaries(
  matchedIds: readonly string[],
  entries: ReadonlyArray<{ id: string; name: string; summary: string | null }>,
  resolvedSummaries?: ReadonlyMap<string, string | null>,
  options: {
    unreadable?: ReadonlySet<string>;
    lang?: string | null;
    /** 行を出した項目の文を、送信直前の照合のために書き出す先。 */
    included?: Map<string, string>;
    linesById?: Map<string, string>;
  } = {},
): string {
  if (matchedIds.length === 0) return "";
  const idSet = new Set(matchedIds);
  const lines: string[] = [];
  let total = 0;
  for (const entry of entries) {
    if (!idSet.has(entry.id)) continue;
    const summary = summaryLineForAi(
      entry,
      options.lang,
      resolvedSummaries,
      options.unreadable,
    );
    if (!summary) continue;
    const line = `- ${entry.name}: ${summary}`;
    if (total + line.length + 1 > CODEX_SUMMARIES_LIMIT) break;
    lines.push(line);
    options.included?.set(entry.id, summary);
    options.linesById?.set(entry.id, line);
    total += line.length + 1;
  }
  return lines.join("\n");
}

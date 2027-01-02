import type { AuthorshipSource } from "@/features/attribution/AuthorshipMark";

/**
 * Who wrote a snippet. The column can only say `ai` or `human`, and an imported
 * snippet is stored as `human` with its text marked `unknown`; the marks win,
 * so imported text is never counted as the author's own.
 */
export function snippetSource(snippet: {
  readonly content: string;
  readonly contentSource?: string | null;
}): AuthorshipSource {
  if (snippet.contentSource === "ai") return "ai";
  return hasUnknownText(snippet.content) ? "unknown" : "human";
}

function hasUnknownText(content: string): boolean {
  // Cheap test first: this runs for every card in the list.
  if (!content.includes("unknown")) return false;
  if (!content.trimStart().startsWith("{")) {
    return /<span[^>]*\sdata-authorship="unknown"/u.test(content);
  }
  try {
    return JSON.stringify(JSON.parse(content), (key, value: unknown) =>
      key === "text" ? undefined : value,
    ).includes('"source":"unknown"');
  } catch {
    return false;
  }
}

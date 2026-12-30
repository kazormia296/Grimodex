import { countHtml } from "@/../electron/shared/authorshipCountHtml";

export type AiMarkOwnerTable =
  | "tree_nodes"
  | "codex_entries"
  | "codex_detail_values"
  | "codex_entry_phases"
  | "snippets"
  | "map_stickies";

const fields: Record<AiMarkOwnerTable, readonly string[]> = {
  tree_nodes: ["content", "unplacedBeatsDoc"],
  codex_entries: ["content", "notes", "summary"],
  codex_detail_values: ["value"],
  codex_entry_phases: ["contentOverride", "summaryOverride"],
  snippets: ["content"],
  map_stickies: ["body"],
};

const htmlTables = new Set<AiMarkOwnerTable>(["snippets", "map_stickies"]);

// sceneBeat 配下と unplacedBeatsDoc の AI の印は本文の文字数には数えないが、bundle の行の選択には含める。
function nodeContainsAiMark(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(nodeContainsAiMark);
  if (value === null || typeof value !== "object") return false;
  const node = value as Readonly<Record<string, unknown>>;
  if (
    Array.isArray(node.marks) &&
    node.marks.some((candidate) => {
      if (
        candidate === null ||
        typeof candidate !== "object" ||
        Array.isArray(candidate)
      )
        return false;
      const mark = candidate as Readonly<Record<string, unknown>>;
      if (
        mark.type !== "authorship" ||
        mark.attrs === null ||
        typeof mark.attrs !== "object" ||
        Array.isArray(mark.attrs)
      )
        return false;
      return (mark.attrs as Readonly<Record<string, unknown>>).source === "ai";
    })
  )
    return true;
  return Array.isArray(node.content) && node.content.some(nodeContainsAiMark);
}

function fieldHasAiMark(table: AiMarkOwnerTable, value: unknown): boolean {
  if (value === null || value === undefined || value === "") return false;
  if (typeof value !== "string") return nodeContainsAiMark(value);
  try {
    return nodeContainsAiMark(JSON.parse(value) as unknown);
  } catch {
    return (
      htmlTables.has(table) &&
      value.trimStart().startsWith("<") &&
      (countHtml(value).ai > 0 ||
        /<span\b(?=[^>]*\bdata-authorship\s*=\s*["']ai["'])[^>]*>[^<]+<\/span\s*>/i.test(
          value,
        ))
    );
  }
}

export function ownerRowHasAiMark(
  table: AiMarkOwnerTable,
  row: Readonly<Record<string, unknown>>,
): boolean {
  return fields[table].some((field) => fieldHasAiMark(table, row[field]));
}

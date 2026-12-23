import { renderPmDocToArchiveMarkdown } from "../exportEngine";
import type { CodexEntry } from "@/features/codex/api";
import { summaryPlain } from "@/../electron/shared/summaryDocument";
import type { ZipExportSettings } from "./types";
import { resolveUniqueSlug, slugifyTitle } from "./slug";

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v) => typeof v === "string")
      : [];
  } catch {
    return [];
  }
}

function parseTags(raw: string | null | undefined): unknown[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function isNotesDoc(notes: string): boolean {
  if (!notes.startsWith("{")) return false;
  try {
    return JSON.parse(notes).type === "doc";
  } catch {
    return false;
  }
}

function buildFrontmatter(entry: CodexEntry): string {
  const lines = [
    "---",
    `id: ${entry.id}`,
    `name: ${JSON.stringify(entry.name)}`,
    `aliases: ${JSON.stringify(parseJsonArray(entry.aliases))}`,
    `excluded_aliases: ${JSON.stringify(parseJsonArray(entry.excludedAliases))}`,
    `summary: ${JSON.stringify(summaryPlain(entry.summary ?? ""))}`,
    `tags: ${JSON.stringify(parseTags(entry.tagsCache))}`,
    `context_mode: ${entry.contextMode}`,
    `children_budget: ${entry.childrenBudget}`,
    `icon: ${entry.icon ? JSON.stringify(entry.icon) : "null"}`,
    "---",
    "",
  ];
  return lines.join("\n");
}

export interface CodexFileEntry {
  path: string;
  content: string;
}

export function serializeCodexEntries(
  entries: CodexEntry[],
  settings: ZipExportSettings,
): CodexFileEntry[] {
  const usedByDir = new Map<string, Set<string>>();
  const files: CodexFileEntry[] = [];
  const markdownOptions = {
    rubyStyle: settings.rubyFormatForArchive,
    emphasisDotsStyle: settings.emphasisDotsFormatForArchive,
    // See sceneSerializer.ts for the cross-mode hardBreak rationale.
    strictLineBreaks: true,
  };

  for (const entry of entries) {
    const typeSlug = slugifyTitle(entry.type || "misc");
    const used = usedByDir.get(typeSlug) ?? new Set<string>();
    usedByDir.set(typeSlug, used);
    const nameSlug = resolveUniqueSlug(entry.name, used);

    const body = renderPmDocToArchiveMarkdown(entry.content, markdownOptions);
    const rawNotes = entry.notes?.trim() ?? "";
    const notes = isNotesDoc(rawNotes)
      ? renderPmDocToArchiveMarkdown(rawNotes, markdownOptions).trim()
      : rawNotes;
    const notesSection = notes ? `\n## Notes\n\n${notes}\n` : "";

    files.push({
      path: `codex/${typeSlug}/${nameSlug}.md`,
      content: buildFrontmatter(entry) + body + notesSection,
    });
  }

  return files;
}

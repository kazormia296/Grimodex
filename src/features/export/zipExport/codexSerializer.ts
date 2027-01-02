import {
  renderCodexNotesMarkdown,
  renderPmDocToArchiveMarkdown,
  renderStoredPmBodyForArchive,
  type ArchiveMarkdownOptions,
} from "../exportEngine";
import {
  isStoredHtml,
  readStoredBody,
} from "@/features/editor/document/readStoredBody";
import { renderTitledBody } from "./bodyRenderError";
import type { CodexEntry } from "@/features/codex/api";
import { summaryPlain } from "@/../electron/shared/summaryDocument";
import type { ZipExportSettings } from "./types";
import { reservePaths, slugifyTitle } from "./slug";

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

/** 保存済み HTML の本文は、画面と同じ読み方で doc にしてから写す。 */
function renderCodexBody(raw: string, options: ArchiveMarkdownOptions): string {
  return isStoredHtml(raw)
    ? renderPmDocToArchiveMarkdown(JSON.stringify(readStoredBody(raw)), options)
    : renderStoredPmBodyForArchive(raw, options);
}

export interface CodexFileEntry {
  path: string;
  content: string;
}

// Custom types can share the foreshadows directory, so plan both lists together.
export function reserveCodexPaths(
  paths: Set<string>,
  entries: CodexEntry[],
  foreshadows: { title: string }[],
) {
  const stems = reservePaths(
    paths,
    [
      ...entries.map(
        (e) =>
          `codex/${slugifyTitle(e.type || "misc")}/${slugifyTitle(e.name)}`,
      ),
      ...foreshadows.map((f) => `codex/foreshadows/${slugifyTitle(f.title)}`),
    ],
    [".md"],
  );
  return {
    codex: stems.slice(0, entries.length),
    foreshadows: stems.slice(entries.length),
  };
}

export function serializeCodexEntries(
  entries: CodexEntry[],
  settings: ZipExportSettings,
  stems = reserveCodexPaths(new Set(), entries, []).codex,
): CodexFileEntry[] {
  const files: CodexFileEntry[] = [];
  const markdownOptions = {
    rubyStyle: settings.rubyFormatForArchive,
    emphasisDotsStyle: settings.emphasisDotsFormatForArchive,
    // See sceneSerializer.ts for the cross-mode hardBreak rationale.
    strictLineBreaks: true,
  };

  for (const [i, entry] of entries.entries()) {
    const body = renderTitledBody(entry.name, () =>
      renderCodexBody(entry.content, markdownOptions),
    );
    const notes = renderCodexNotesMarkdown(entry.notes ?? "", markdownOptions);
    const notesSection = notes ? `\n## Notes\n\n${notes}\n` : "";

    files.push({
      path: `${stems[i]}.md`,
      content: buildFrontmatter(entry) + body + notesSection,
    });
  }

  return files;
}

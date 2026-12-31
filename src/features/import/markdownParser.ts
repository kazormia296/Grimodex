/**
 * Markdown import parser — single structured file or multi-file folder/ZIP.
 */

import { unzipSync, strFromU8 } from "fflate";
import {
  basename,
  titleFromFilename,
} from "@/features/external-mount/sourceUri";
import type { ImportedNode, ParsedChapter, ParsedScene } from "./importTypes";
import {
  MAX_IMPORT_FOLDER_DEPTH,
  importPathDepthViolation,
} from "./importFileLimits";

export interface MarkdownParseResult {
  projectTitle: string;
  /** Flat chapters for single-file import (2-level). */
  chapters: ParsedChapter[];
  /** Recursive tree for multi-file import. */
  tree: ImportedNode[];
}

export interface MarkdownFileEntry {
  relPath: string;
  content: string;
}

/** Index explicit closes backwards so an unclosed fence never hides later blocks. */
function fenceEnds(lines: string[]) {
  const ends = new Map<number, number>();
  // Nearest closing line by marker, indentation and opening run length.
  const backticks: number[][] = [];
  const tildes: number[][] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const marker = /^( *)((?:[-+*]|\d{1,9}[.)])[ \t]{1,4})?(`{3,}|~{3,})/.exec(
      line,
    );
    if (!marker) continue;
    const indent = marker[1]!.length;
    const list = marker[2];
    const run = marker[3]!;
    const rest = line.slice(marker[0].length);
    const closes = run[0] === "`" ? backticks : tildes;
    if (indent <= 3 && (run[0] === "~" || !rest.includes("`"))) {
      const maxIndent = list ? indent + list.length : 3;
      let end = Infinity;
      for (let col = 0; col <= maxIndent; col++) {
        end = Math.min(end, closes[col]?.[run.length] ?? Infinity);
      }
      ends.set(i, end);
    }
    if (!list && /^[ \t]*$/.test(rest)) {
      const atIndent = (closes[indent] ??= []);
      for (let size = 3; size <= run.length; size++) atIndent[size] = i;
    }
  }
  return ends;
}

/** Keep source line indices so only structural headings are removed. */
function markdownHeadings(lines: string[]) {
  const ends = fenceEnds(lines);
  const headings = new Map<number, { level: number; title: string }>();
  let firstUnclosed = Infinity;
  for (let index = 0; index < lines.length; index++) {
    const end = ends.get(index);
    if (end === Infinity) {
      firstUnclosed = Math.min(firstUnclosed, index);
      continue;
    }
    if (end !== undefined) {
      index = end;
      continue;
    }
    const match = /^(#{1,6})\s+(.*)$/.exec(lines[index]!);
    if (match) {
      const level = match[1]!.length;
      const title = match[2]!.trim();
      if (title || level === 1) headings.set(index, { level, title });
    }
  }
  return { headings, firstUnclosed };
}

/** Parse a single structured markdown file into chapters/scenes. */
export function parseMarkdownSingle(text: string): MarkdownParseResult {
  const lines = text.split(/\r?\n/);
  const { headings, firstUnclosed } = markdownHeadings(lines);
  const levels = new Set<number>();
  for (const { level, title } of headings.values()) {
    if (title) levels.add(level);
  }
  const minLevel = levels.size ? Math.min(...levels) : 1;
  const maxLevel = levels.size ? Math.max(...levels) : 1;

  const twoLevelOnly = maxLevel - minLevel <= 1;
  const chapterLevel = twoLevelOnly ? minLevel : minLevel + 1;
  const sceneLevel = twoLevelOnly ? minLevel + 1 : minLevel + 2;
  const skipTitle = !twoLevelOnly;

  let projectTitle = "Imported Project";
  let titleSkipped = false;

  const chapters: ParsedChapter[] = [];
  let currentChapter: ParsedChapter | null = null;
  let currentScene: ParsedScene | null = null;
  let bodyLines: string[] = [];

  function startChapter(title = "Untitled"): ParsedChapter {
    const chapter = { id: crypto.randomUUID(), title, scenes: [] };
    chapters.push(chapter);
    return chapter;
  }

  if (!levels.size && headings.size) currentChapter = startChapter();

  function flushScene(): void {
    if (!currentScene && bodyLines.length) ensureScene();
    if (!currentScene) return;
    currentScene.body = "";
    currentScene.bodyMarkdown = bodyLines.join("\n").replace(/^\n+|\n+$/g, "");
    bodyLines = [];
  }

  /**
   * H1+H2+H3 mixed files (skipTitle=true) where chapter-level (H2) has direct
   * content before any scene-level (H3) heading used to silently drop that
   * content. Synthesise a scene named after the chapter to hold it — this also
   * captures the entire chapter body when no H3 ever appears.
   *
   * Preamble text normally has no scene. If it contains an unfinished fence,
   * carry it into the first scene instead of losing the block.
   */
  function ensureScene(): boolean {
    if (currentScene) return true;
    if (!currentChapter) return false;
    currentScene = {
      id: crypto.randomUUID(),
      title: currentChapter.title,
      body: "",
    };
    currentChapter.scenes.push(currentScene);
    return true;
  }

  for (const [index, line] of lines.entries()) {
    const heading = headings.get(index);
    if (heading) {
      const { level, title } = heading;
      if (!title) continue;

      if (level === minLevel && skipTitle && !titleSkipped) {
        projectTitle = title;
        titleSkipped = true;
        continue;
      }

      if (level === chapterLevel) {
        flushScene();
        currentScene = null;
        currentChapter = startChapter(title);
        continue;
      }

      if (level === sceneLevel) {
        if (currentScene) flushScene();
        currentChapter ??= startChapter();
        currentScene = {
          id: crypto.randomUUID(),
          title,
          body: "",
        };
        currentChapter.scenes.push(currentScene);
        continue;
      }

      // Heading at a non-chapter/scene level (e.g. H4 under chapter=H2/scene=H3
      // or H1 inside a 2-level body) — preserve verbatim in body markdown so
      // the source structure round-trips intact.
      if (ensureScene()) bodyLines.push(line);
      continue;
    }

    // Skip leading blank lines until the first body line of the scene to keep
    // bodyMarkdown clean; once any body line exists, preserve blanks.
    if (!currentScene && !bodyLines.length && line.trim() === "") continue;
    if (!currentChapter && index === firstUnclosed) {
      bodyLines = lines.slice(0, index).filter((_, i) => !headings.has(i));
    }
    if (ensureScene() || index >= firstUnclosed) bodyLines.push(line);
  }

  flushScene();

  return {
    projectTitle,
    chapters,
    tree: [],
  };
}

/** zip import の展開後サイズ・エントリ数の上限 (zip-bomb / 過大 zip 対策, security audit PIO-3)。 */
const MAX_MARKDOWN_TOTAL_BYTES = 256 * 1024 * 1024; // 256 MiB
const MAX_MARKDOWN_ENTRIES = 50_000;

/** Parse a ZIP containing .md files into a recursive folder tree. */
export function parseMarkdownZip(zipBytes: Uint8Array): MarkdownParseResult {
  // zip-bomb / 過大 zip による renderer のメモリ枯渇を防ぐため、.md エントリのみ
  // 展開し、宣言サイズ・エントリ数に上限を課す (security audit PIO-3)。filter が
  // false を返すエントリは展開されない (非 .md を materialize しない)。
  let totalDeclared = 0;
  let mdCount = 0;
  const files = unzipSync(zipBytes, {
    filter: (f) => {
      const name = f.name;
      if (!name.endsWith(".md") && !name.endsWith(".markdown")) return false;
      if (name.includes("__MACOSX")) return false;
      if (importPathDepthViolation(name)) {
        throw new Error(
          `ZIP 内のフォルダー階層が深すぎます (上限 ${MAX_IMPORT_FOLDER_DEPTH} 階層)`,
        );
      }
      mdCount += 1;
      // size は圧縮後サイズ。alloc 量 (inflate の out バッファ) を bound するには
      // 非圧縮サイズ originalSize を合算する必要がある。
      totalDeclared += f.originalSize;
      if (mdCount > MAX_MARKDOWN_ENTRIES) {
        throw new Error(
          `ZIP 内の Markdown ファイルが多すぎます (上限 ${MAX_MARKDOWN_ENTRIES} 件)`,
        );
      }
      if (totalDeclared > MAX_MARKDOWN_TOTAL_BYTES) {
        throw new Error(
          `ZIP の展開後サイズが上限 (${Math.round(
            MAX_MARKDOWN_TOTAL_BYTES / (1024 * 1024),
          )} MiB) を超えています`,
        );
      }
      return true;
    },
  });
  const entries: MarkdownFileEntry[] = [];

  for (const [path, data] of Object.entries(files)) {
    entries.push({
      relPath: path.replace(/\\/g, "/"),
      content: strFromU8(data),
    });
  }

  return parseMarkdownMulti(entries);
}

/** Parse multiple markdown files (folder import) into a recursive tree. */
export function parseMarkdownMulti(
  files: MarkdownFileEntry[],
): MarkdownParseResult {
  for (const file of files) {
    if (importPathDepthViolation(file.relPath)) {
      throw new Error(
        `Markdown のフォルダー階層が深すぎます (上限 ${MAX_IMPORT_FOLDER_DEPTH} 階層)`,
      );
    }
  }
  const sorted = [...files].sort((a, b) =>
    a.relPath.localeCompare(b.relPath, undefined, { numeric: true }),
  );

  let projectTitle: string | undefined;

  interface FolderBuilder {
    kind: "folder";
    id: string;
    title: string;
    children: Map<string, FolderBuilder | ImportedNode>;
    pathKey: string;
  }

  const root: FolderBuilder = {
    kind: "folder",
    id: crypto.randomUUID(),
    title: "__root__",
    children: new Map(),
    pathKey: "",
  };

  for (const file of sorted) {
    const normalized = file.relPath.replace(/\\/g, "/");
    const parts = normalized.split("/");
    const filename = parts.pop()!;
    if (!filename) continue;

    let current = root;
    let pathSoFar = "";

    for (const part of parts) {
      pathSoFar = pathSoFar ? `${pathSoFar}/${part}` : part;
      let child = current.children.get(part);
      if (!child || child.kind !== "folder") {
        const folder: FolderBuilder = {
          kind: "folder",
          id: crypto.randomUUID(),
          title: part,
          children: new Map(),
          pathKey: pathSoFar,
        };
        current.children.set(part, folder);
        child = folder;
      }
      current = child as FolderBuilder;
    }

    const lines = file.content.split(/\r?\n/);
    let sceneTitle = titleFromFilename(filename);
    const { headings } = markdownHeadings(lines);
    for (const [index, { level, title }] of headings) {
      if (level !== 1) continue;
      lines.splice(index, 1);
      if (title) {
        projectTitle ??= title;
        sceneTitle = title;
      }
      break;
    }

    const scene: ImportedNode = {
      kind: "scene",
      id: crypto.randomUUID(),
      title: sceneTitle,
      body: "",
      bodyMarkdown: lines.join("\n").trim(),
    };

    const sceneKey = `__scene__:${filename}`;
    current.children.set(sceneKey, scene);
  }

  return {
    projectTitle:
      projectTitle ??
      (sorted[0]
        ? titleFromFilename(basename(sorted[0].relPath))
        : "Imported Project"),
    chapters: [],
    tree: flattenFolderBuilder(root),
  };
}

function flattenFolderBuilder(builder: {
  kind: "folder";
  id: string;
  title: string;
  children: Map<string, unknown>;
  pathKey: string;
}): ImportedNode[] {
  const nodes: ImportedNode[] = [];

  const childEntries = [...builder.children.entries()].sort(([a], [b]) => {
    const aIsScene = a.startsWith("__scene__:");
    const bIsScene = b.startsWith("__scene__:");
    if (aIsScene !== bIsScene) return aIsScene ? 1 : -1;
    return a.localeCompare(b, undefined, { numeric: true });
  });

  for (const [, child] of childEntries) {
    if (
      child &&
      typeof child === "object" &&
      "kind" in child &&
      child.kind === "folder"
    ) {
      const folder = child as {
        kind: "folder";
        id: string;
        title: string;
        children: Map<string, unknown>;
        pathKey: string;
      };
      nodes.push({
        kind: "folder",
        id: folder.id,
        title: folder.title,
        children: flattenFolderBuilder(folder),
      });
    } else if (
      child &&
      typeof child === "object" &&
      "kind" in child &&
      child.kind === "scene"
    ) {
      nodes.push(child as ImportedNode);
    }
  }

  return nodes;
}

/** Count scenes in an ImportedNode tree. */
export function countScenesInTree(nodes: ImportedNode[]): number {
  let count = 0;
  for (const n of nodes) {
    if (n.kind === "scene") count++;
    else count += countScenesInTree(n.children);
  }
  return count;
}

/** Count folders in an ImportedNode tree. */
export function countFoldersInTree(nodes: ImportedNode[]): number {
  let count = 0;
  for (const n of nodes) {
    if (n.kind === "folder") {
      count++;
      count += countFoldersInTree(n.children);
    }
  }
  return count;
}

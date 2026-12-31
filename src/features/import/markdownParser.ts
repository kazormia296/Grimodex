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

const lineBreak = /\r{0,2}\n/;

type MarkdownMode = "single" | "multi";

function matchHeading(line: string, mode: MarkdownMode) {
  const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
  if (match) return { level: match[1]!.length, title: match[2]!.trim() };
  // Only folder/ZIP imports strip an H1 with just a separator space.
  if (mode === "multi" && /^#\s+$/.test(line)) return { level: 1, title: "" };
}

// CommonMark tab stops are four columns apart, including after a list marker.
function columns(prefix: string): number {
  let col = 0;
  for (const char of prefix) col += char === "\t" ? 4 - (col % 4) : 1;
  return col;
}

/** 一つでも対が曖昧なら、それまでに閉じた範囲も含めて全て破棄する。 */
function fenceEnds(lines: string[]) {
  const ends = new Map<number, number>();
  let open: { index: number; run: string } | undefined;
  let contentIndent = 0;
  for (const [index, source] of lines.entries()) {
    const line = source.trimEnd();
    if (!line) continue;
    const prefix =
      /^([ \t]*)((?:[-+*]|\d{1,9}[.)])[ \t]{1,4})?(`{3,}|~{3,})?/.exec(line)!;
    const [, space, list, run] = prefix;
    const indent = columns(space!);
    // リスト本文より浅い行（行頭の見出しを含む）は囲みを継続できない。
    if (indent < contentIndent) {
      if (open) return;
      contentIndent = 0;
    }
    if (!open && list) {
      if (indent > 3) continue;
      contentIndent = columns(space! + list);
    }
    if (!run || indent > contentIndent + 3) continue;

    const rest = line.slice(prefix[0].length);
    const tilde = run[0] === "~";
    if (tilde ? rest.endsWith("~~~") : rest.includes("`")) continue;
    if (!open) {
      // 裸の ~~~ は区切り線。言語付きの囲みを閉じるときだけ数える。
      if (tilde && !rest) continue;
      open = { index, run };
    } else if (run[0] === open.run[0]) {
      if (list || rest) return;
      if (run.length < open.run.length) continue;
      ends.set(open.index, index);
      open = undefined;
    }
  }
  return open ? undefined : ends;
}

/** Keep source line indices so only structural headings are removed. */
function markdownHeadings(lines: string[], mode: MarkdownMode) {
  const ends = fenceEnds(lines);
  const headings = new Map<number, { level: number; title: string }>();
  for (let index = 0; index < lines.length; index++) {
    const end = ends?.get(index);
    if (end !== undefined) {
      index = end;
      continue;
    }
    const heading = matchHeading(lines[index]!, mode);
    if (heading) headings.set(index, heading);
  }
  return headings;
}

/** 字下げや行末の空白を残すため、本文の前後の空行だけを除く。 */
function joinBodyLines(lines: string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start] === "") start++;
  while (end > start && lines[end - 1] === "") end--;
  return lines.slice(start, end).join("\n");
}

/** Parse a single structured markdown file into chapters/scenes. */
export function parseMarkdownSingle(text: string): MarkdownParseResult {
  const lines = text.split(lineBreak);
  const headings = markdownHeadings(lines, "single");
  const levels = new Set<number>();
  for (const { level } of headings.values()) levels.add(level);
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

  function flushScene(): void {
    if (!currentScene && bodyLines.length) ensureScene();
    if (!currentScene) return;
    currentScene.body = "";
    currentScene.bodyMarkdown = joinBodyLines(bodyLines);
    bodyLines = [];
  }

  /**
   * H1+H2+H3 mixed files (skipTitle=true) where chapter-level (H2) has direct
   * content before any scene-level (H3) heading used to silently drop that
   * content. Synthesise a scene named after the chapter to hold it — this also
   * captures the entire chapter body when no H3 ever appears.
   *
   * Carry preamble and project title text into the first scene.
   */
  function ensureScene(): void {
    if (currentScene || !currentChapter) return;
    currentScene = {
      id: crypto.randomUUID(),
      title: currentChapter.title,
      body: "",
    };
    currentChapter.scenes.push(currentScene);
  }

  for (const [index, line] of lines.entries()) {
    const heading = headings.get(index);
    if (heading) {
      const { level, title } = heading;
      if (level === minLevel && skipTitle && !titleSkipped) {
        if (title) projectTitle = title;
        titleSkipped = true;
        continue;
      }

      if (
        level === chapterLevel ||
        (!title && !currentChapter && !titleSkipped)
      ) {
        flushScene();
        currentScene = null;
        const loneEmptyH1 = !title && level === 1 && headings.size === 1;
        currentChapter = startChapter(loneEmptyH1 ? undefined : title);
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
    }

    // A blank after the chapter heading must not turn preamble text into a scene.
    if (!currentScene && (!bodyLines.length || currentChapter) && !line.trim())
      continue;
    ensureScene();
    bodyLines.push(line);
  }

  if (!currentChapter && bodyLines.length) currentChapter = startChapter();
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

    const lines = file.content.split(lineBreak);
    let sceneTitle = titleFromFilename(filename);
    const headings = markdownHeadings(lines, "multi");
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
      bodyMarkdown: joinBodyLines(lines),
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

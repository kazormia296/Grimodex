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
  /** 確認画面用の前書き（最大2行）。空配列なら知らせだけを表示する。 */
  prefaceLines?: readonly string[];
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

const fenceLanguage = /^[A-Za-z0-9+#._-]+$/;

/** 一つでも対が曖昧なら、それまでに閉じた範囲も含めて全て破棄する。 */
function fenceEnds(lines: string[]) {
  const ends = new Map<number, number>();
  let open: { index: number; length: number } | undefined;
  for (const [index, source] of lines.entries()) {
    // 言語名が直結した場合だけ曖昧。裸の ~~~ や飾りは本文。
    const tilde = source.lastIndexOf("~~~");
    if (tilde >= 0 && fenceLanguage.test(source.slice(tilde + 3).trimEnd()))
      return;
    if (!source.includes("```")) continue;
    const run = /^`{3,}/.exec(source)?.[0];
    if (!run) return;
    const rest = source.slice(run.length).trim();
    if (rest && (open || !fenceLanguage.test(rest))) return;

    if (!open) {
      open = { index, length: run.length };
    } else if (run.length >= open.length) {
      ends.set(open.index, index);
      open = undefined;
    }
  }
  return open ? undefined : ends;
}

/** キーのない区切りや、# 行・普通の文を含む前書きは丸ごと残す。 */
function frontmatterLength(lines: string[]): number {
  if (lines[0] !== "---") return 0;
  let hasKey = false;
  let afterKey = false;
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (line === "---") return hasKey ? index + 1 : 0;
    if (!line.trim()) {
      afterKey = false;
      continue;
    }
    if (afterKey && /^[ \t]/.test(line)) continue;
    afterKey = /^[A-Za-z0-9_.-]+:(?:[ \t]|$)/.test(line);
    if (afterKey) hasKey = true;
    else if (!/^-[ \t]+\S/.test(line)) return 0;
  }
  return 0;
}

/** 囲みは YAML を含むファイル全体で調べ、単一ファイルだけ先頭の YAML を除く。 */
function markdownContent(text: string, mode: MarkdownMode) {
  const lines = text.split(lineBreak);
  const ends = fenceEnds(lines);
  const start = mode === "single" ? frontmatterLength(lines) : 0;
  const headings = new Map<number, { level: number; title: string }>();
  for (let index = start; index < lines.length; index++) {
    const end = ends?.get(index);
    if (end !== undefined) {
      index = end;
      continue;
    }
    const heading = matchHeading(lines[index]!, mode);
    if (heading) headings.set(index - start, heading);
  }
  return { lines: start ? lines.slice(start) : lines, headings };
}

/** 字下げや行末の空白を残すため、本文の前後の空行だけを除く。 */
function joinBodyLines(lines: string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start] === "") start++;
  while (end > start && lines[end - 1] === "") end--;
  return lines.slice(start, end).join("\n");
}

const visibleText = /[^\s\p{Cc}\p{Default_Ignorable_Code_Point}]/u;

function prefacePreview(lines: readonly string[]): string[] | undefined {
  if (!lines.some((line) => visibleText.test(line))) return;

  const excerpt: string[] = [];
  let inComment = false;
  let inTag = false;
  let lastCloseIndex = -1;
  lines.forEach((l, i) => {
    if (l.includes(">")) lastCloseIndex = i;
  });
  for (const [index, source] of lines.entries()) {
    let line = source;
    // 行をまたぐ開始タグは、コメントと同じく次の「>」まで除く。
    if (inTag) {
      // コメントが先に始まるなら、タグはそこで終わったものとして、コメントの処理に任せる。
      const end = line.indexOf(">");
      const comment = line.indexOf("<!--");
      inTag = false;
      if (comment === -1 || (end !== -1 && end < comment)) {
        if (end === -1) continue;
        line = line.slice(end + 1);
      }
    }
    if (inComment) {
      const end = line.indexOf("-->");
      if (end === -1) continue;
      line = line.slice(end + 3);
      inComment = false;
    }
    const laterHasClose = index < lastCloseIndex;
    const noComment = line.replace(/<!--.*?(-->|$)/gs, (_, end: string) => {
      inComment = !end;
      return "";
    });
    // 行をまたぐタグは、行頭（空白だけが前にある）の「<」＋英字か「/」だけ。
    // 閉じ忘れは次の「>」まで（前書きに無ければ行末まで）除く。
    const lead =
      /^\s*<\/?[a-z](?:[^>"']|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)/i.exec(
        noComment,
      )?.[0];
    let rest = noComment;
    if (lead !== undefined) {
      if (!lead.endsWith(">") && laterHasClose && !inComment) inTag = true;
      rest = noComment.slice(lead.length);
    }
    // 行の途中の「<」は、同じ行で閉じるタグだけ除く（「a<b」「1 < 2」は残す）。
    const text = rest.replace(/<\/?[a-z](?:[^>"']|"[^"]*"|'[^']*')*>/gi, "");
    if (visibleText.test(text)) excerpt.push(text.trim());
    if (excerpt.length === 2) break;
  }
  return excerpt;
}

/** Parse a single structured markdown file into chapters/scenes. */
export function parseMarkdownSingle(text: string): MarkdownParseResult {
  const { lines, headings } = markdownContent(text, "single");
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
  let sawChapterHeading = false;
  let prefaceLines: string[] | undefined;

  function startChapter(title = "Untitled"): ParsedChapter {
    // 場面が章見出しに先行しても、最初の場面に持ち越す行だけを控える。
    if (!chapters.length && headings.size)
      prefaceLines = prefacePreview(bodyLines);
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
        sawChapterHeading = true;
        flushScene();
        currentScene = null;
        const useDefaultTitle =
          !title && (level === 2 || (level === 1 && headings.size === 1));
        currentChapter = startChapter(useDefaultTitle ? undefined : title);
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
    prefaceLines: sawChapterHeading ? prefaceLines : undefined,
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

    const { lines, headings } = markdownContent(file.content, "multi");
    let sceneTitle = titleFromFilename(filename);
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

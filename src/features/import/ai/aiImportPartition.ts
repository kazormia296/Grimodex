import type { ImportPartitionParams } from "@/prompts/shared/importMaterial";
import { normalizeName, type AiImportSection } from "./aiImportResponse";
import type {
  AiImportFile,
  AiImportLineRange,
  AiImportScene,
  AiImportTreeItem,
} from "./aiImportTypes";
import { fileStem } from "./aiImportSource";

const HEADING =
  /^\s*(?:#{1,6}\s|第[0-9０-９〇一二三四五六七八九十百千]+[章話節部幕回巻]|序章|終章|間章|幕間|プロローグ|エピローグ|(?:chapter|part|scene|prologue|epilogue)\b)/iu;
const SEPARATOR = /^\s*[*＊※◇◆☆★○●□■・\-—―─=＝~〜…#＃\s]+$/u;
/** An unmarked file up to this size is taken as one scene without asking. */
const UNMARKED_SCENE_MAX_CHARS = 20_000;
const PREVIEW_CHARS = 40;
const CANDIDATES_PER_SEND = 300;
/** A longer line is prose even when the AI calls it a heading. */
const MAX_HEADING_CHARS = 80;

type Candidate = ImportPartitionParams["candidates"][number];

const isBlank = (line: string | undefined): boolean => !line?.trim();
const isMarker = (line: string): boolean =>
  !isBlank(line) && (HEADING.test(line) || SEPARATOR.test(line));

/**
 * Lines that could begin a section, grouped into sends. Empty when the file has
 * no heading or break mark and is short enough to be one scene.
 */
export function partitionSends(file: AiImportFile): Candidate[][] {
  // The confirm step asks again on every change, and a file never changes.
  let sends = sendsByFile.get(file);
  if (!sends) sendsByFile.set(file, (sends = findSends(file)));
  return sends;
}

const sendsByFile = new WeakMap<AiImportFile, Candidate[][]>();

function findSends(file: AiImportFile): Candidate[][] {
  const first = file.lines.findIndex((line) => !isBlank(line));
  const marked = file.lines.some(
    (line, index) => index > first && isMarker(line),
  );
  if (!marked && file.charCount <= UNMARKED_SCENE_MAX_CHARS) return [];
  const candidates: Candidate[] = [];
  let next = "";
  for (let index = file.lines.length - 1; index >= 0; index -= 1) {
    const line = file.lines[index]!;
    if (isBlank(line)) continue;
    const text = line.slice(0, PREVIEW_CHARS);
    if (isMarker(line) || isBlank(file.lines[index - 1])) {
      candidates.push({ line: index + 1, text, next });
    }
    next = text;
  }
  candidates.reverse();
  if (candidates.length < 2) return [];
  const sends: Candidate[][] = [];
  for (let at = 0; at < candidates.length; at += CANDIDATES_PER_SEND) {
    sends.push(candidates.slice(at, at + CANDIDATES_PER_SEND));
  }
  return sends;
}

function headingText(line: string): string {
  return line.replace(/^\s*#{1,6}(?=\s)/u, "").trim();
}

/** The characters of a range, exactly as the file has them. */
export function rangeLines(
  file: AiImportFile,
  range: Pick<AiImportLineRange, "startLine" | "endLine">,
): string[] {
  return file.lines.slice(range.startLine - 1, range.endLine);
}

export function sceneLines(file: AiImportFile, scene: AiImportScene): string[] {
  const lines = rangeLines(file, scene.range);
  return scene.titleFromFirstLine ? lines.slice(1) : lines;
}

/** The chapter heading a scene opens with, even when its title is a file name. */
export function openingHeading(
  file: AiImportFile,
  scene: AiImportScene,
): string {
  const line = rangeLines(file, scene.range).find((text) => !isBlank(text));
  return line && line.length <= MAX_HEADING_CHARS && HEADING.test(line)
    ? headingText(line)
    : "";
}

function makeScene(
  file: AiImportFile,
  startLine: number,
  endLine: number,
  title: string,
): AiImportScene {
  const first = headingText(file.lines[startLine - 1] ?? "");
  // The heading moves into the title only when it is the title, so no
  // character of the file is lost.
  const titleFromFirstLine =
    first !== "" && normalizeName(first) === normalizeName(title);
  return {
    id: crypto.randomUUID(),
    title: titleFromFirstLine ? first : title,
    range: { fileKey: file.key, startLine, endLine },
    titleFromFirstLine,
  };
}

/** Every line of the file lands in exactly one scene or folder title. */
export function buildManuscriptItems(
  file: AiImportFile,
  sections: readonly AiImportSection[],
): AiImportTreeItem[] {
  const lineCount = file.lines.length;
  const items: AiImportTreeItem[] = [];
  let chapter: { title: string; children: AiImportTreeItem[] } | null = null;

  function addScene(start: number, end: number, title: string): void {
    const scene = makeScene(file, start, end, title);
    if (sceneLines(file, scene).every(isBlank) && !title) return;
    (chapter?.children ?? items).push({ kind: "scene", ...scene });
  }

  const firstLine = sections[0]?.line ?? lineCount + 1;
  if (!file.lines.slice(0, firstLine - 1).every(isBlank)) {
    addScene(1, firstLine - 1, "");
  }
  sections.forEach((section, index) => {
    const end = (sections[index + 1]?.line ?? lineCount + 1) - 1;
    if (section.level === "scene") {
      addScene(section.line, end, section.title);
      return;
    }
    const heading = makeScene(file, section.line, end, section.title);
    const line = file.lines[section.line - 1] ?? "";
    const title =
      heading.title ||
      (HEADING.test(line) && line.length <= MAX_HEADING_CHARS
        ? headingText(line)
        : "");
    chapter = { title, children: [] };
    items.push({ kind: "folder", id: crypto.randomUUID(), ...chapter });
    const own = makeScene(file, section.line, end, title);
    if (!sceneLines(file, own).every(isBlank)) {
      chapter.children.push({ kind: "scene", ...own });
    }
  });
  // A file of headings only is an outline; keep it as one scene, not as nothing.
  return listScenes(items).length > 0
    ? items
    : [{ kind: "scene", ...makeScene(file, 1, lineCount, "") }];
}

/** Scenes the AI pointed at inside a mixed file. */
export function buildMixedItems(
  file: AiImportFile,
  scenes: readonly { title: string; startLine: number; endLine: number }[],
): AiImportTreeItem[] {
  return scenes.map(({ title, startLine, endLine }) => ({
    kind: "scene",
    ...makeScene(file, startLine, endLine, title),
  }));
}

/** Place each file's scenes under its directories, in file order. */
export function buildImportTree(
  files: readonly {
    readonly file: AiImportFile;
    readonly items: readonly AiImportTreeItem[];
  }[],
  untitled: (number: number) => string,
): AiImportTreeItem[] {
  const filled = files.filter(({ items }) => items.length > 0);
  const root: AiImportTreeItem[] = [];
  const folders = new Map<string, AiImportTreeItem[]>([["", root]]);

  function directory(path: string): AiImportTreeItem[] {
    const existing = folders.get(path);
    if (existing) return existing;
    const at = path.lastIndexOf("/");
    const children: AiImportTreeItem[] = [];
    directory(at < 0 ? "" : path.slice(0, at)).push({
      kind: "folder",
      id: crypto.randomUUID(),
      title: path.slice(at + 1),
      children,
    });
    folders.set(path, children);
    return children;
  }

  for (const { file, items } of filled) {
    const at = file.path.lastIndexOf("/");
    const parent = directory(at < 0 ? "" : file.path.slice(0, at));
    const stem = fileStem(file.path);
    if (items.length === 1) {
      const only = items[0]!;
      parent.push(
        only.kind === "scene"
          ? { ...only, title: only.title || stem }
          : {
              ...withTitles([only], untitled)[0]!,
              title: only.title || stem,
              untitled: false,
            },
      );
    } else if (filled.length === 1) {
      parent.push(...withTitles(items, untitled));
    } else {
      parent.push({
        kind: "folder",
        id: crypto.randomUUID(),
        title: stem,
        children: withTitles(items, untitled),
      });
    }
  }
  return root;
}

function withTitles(
  items: readonly AiImportTreeItem[],
  untitled: (number: number) => string,
): AiImportTreeItem[] {
  let number = 0;
  const name = (item: AiImportTreeItem): AiImportTreeItem => {
    if (item.kind === "folder") {
      return {
        ...item,
        title: item.title || untitled(number + 1),
        untitled: !item.title,
        children: item.children.map(name),
      };
    }
    number += 1;
    return item.title
      ? item
      : { ...item, title: untitled(number), untitled: true };
  };
  return items.map(name);
}

export function listScenes(
  items: readonly AiImportTreeItem[],
): AiImportScene[] {
  return items.flatMap((item) =>
    item.kind === "scene" ? [item] : listScenes(item.children),
  );
}

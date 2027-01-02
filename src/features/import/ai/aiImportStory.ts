import { getSchema } from "@tiptap/core";
import type { Node as PmNode, Schema } from "@tiptap/pm/model";
import { getEditorExtensions } from "@/features/editor/extensions";
import type { PlotPhaseType } from "@/db/schema";
import { originalContent } from "./aiImportContent";
import { listScenes, openingHeading, sceneLines } from "./aiImportPartition";
import {
  normalizeName,
  type AiImportReplyForeshadow,
  type AiImportReplyThread,
} from "./aiImportResponse";
import { kanjiNumbersToDigits } from "./aiImportSource";
import type {
  AiImportFile,
  AiImportForeshadowCandidate,
  AiImportLineRange,
  AiImportQuote,
  AiImportThreadCandidate,
  AiImportThreadStep,
  AiImportTreeItem,
} from "./aiImportTypes";

interface TextBlock {
  /** One UTF-16 unit per document position, so an index is an offset. */
  readonly text: string;
  readonly start: number;
}

/** Ruby, images and line breaks take one position and match no quote. */
const LEAF = "\ufffc";

// Scenes also have images and task lists, which the central schema lacks.
let schema: Schema | null = null;

function readScene(content: string): PmNode | null {
  schema ??= getSchema(getEditorExtensions());
  try {
    return schema.nodeFromJSON(JSON.parse(content));
  } catch {
    return null;
  }
}

/** A body that cannot be read has no position to link to. */
function textBlocks(content: string): TextBlock[] {
  if (content === "{}") return [];
  const blocks: TextBlock[] = [];
  readScene(content)?.descendants((node, position) => {
    if (!node.isTextblock) return true;
    let text = "";
    node.forEach((child) => {
      text += child.isText ? child.text! : LEAF.repeat(child.nodeSize);
    });
    blocks.push({ text, start: position + 1 });
    return false;
  });
  return blocks;
}

function findIn(
  blocks: readonly TextBlock[],
  quote: string,
): { from: number; to: number }[] {
  const found: { from: number; to: number }[] = [];
  for (const { text, start } of blocks) {
    for (
      let at = text.indexOf(quote);
      at >= 0;
      at = text.indexOf(quote, at + 1)
    ) {
      found.push({ from: start + at, to: start + at + quote.length });
    }
  }
  return found;
}

/** Where the saved body has the quote, or null unless it is there just once. */
export function quotePosition(
  content: string,
  quote: string,
): { from: number; to: number } | null {
  const found = findIn(textBlocks(content), quote);
  return found.length === 1 ? found[0]! : null;
}

const PLACE_NUMBER =
  /^\s*(?:第\s*\d+\s*[章話節部幕回巻]|(?:chapter|part|scene|episode)\s*\d+)/iu;

interface PlaceName {
  readonly key: string;
  /** The leading `第3章` or `Chapter 3`, and whether nothing follows it. */
  readonly number: string | null;
  readonly isNumberOnly: boolean;
}

function placeName(title: string): PlaceName {
  const text = kanjiNumbersToDigits(title.normalize("NFKC"));
  // Read before the spaces go: `Chapter 1 2 Days Later` is not chapter 12.
  const number = PLACE_NUMBER.exec(text)?.[0];
  return {
    key: normalizeName(text),
    number: number ? normalizeName(number) : null,
    isNumberOnly:
      number !== undefined && number.length === text.trimEnd().length,
  };
}

/**
 * Resolve a chapter or scene name to the one scene it means. `第3章` also means
 * the chapter titled `第三章 帰還`. Two possible scenes, or a chapter of several
 * scenes, mean none. Names the app made up do not count.
 */
function placeResolver(
  tree: readonly AiImportTreeItem[],
  files: readonly AiImportFile[],
): (place: string) => string | null {
  const named: (PlaceName & { sceneId: string | null })[] = [];
  const add = (title: string, sceneId: string | null): void => {
    named.push({ ...placeName(title), sceneId });
  };
  const visit = (items: readonly AiImportTreeItem[]): void => {
    for (const item of items) {
      const scenes = item.kind === "scene" ? [item] : listScenes([item]);
      if (scenes.length > 0 && !item.untitled) {
        add(item.title, scenes.length === 1 ? scenes[0]!.id : null);
      }
      if (item.kind === "folder") visit(item.children);
    }
  };
  visit(tree);
  for (const scene of listScenes(tree)) {
    const file = files.find(({ key }) => key === scene.range.fileKey);
    const heading = file && openingHeading(file, scene);
    if (heading) add(heading, scene.id);
  }
  return (place) => {
    const wanted = placeName(place);
    const only = (
      matches: readonly { sceneId: string | null }[],
    ): string | null => {
      const ids = new Set(matches.map(({ sceneId }) => sceneId));
      return ids.size === 1 ? [...ids][0]! : null;
    };
    const exact = named.filter(
      ({ key, number }) => key === wanted.key && number === wanted.number,
    );
    if (exact.length > 0) return only(exact);
    if (!wanted.isNumberOnly) return null;
    return only(named.filter(({ number }) => number === wanted.number));
  };
}

type Found<T> = readonly { readonly fileKey: string; readonly entry: T }[];

/** Add a range, joined with those it overlaps, so no line is saved twice. */
export function pushRange(
  ranges: AiImportLineRange[],
  range: AiImportLineRange,
): void {
  let joined = range;
  let at = ranges.length;
  // Joining can reach an earlier range that the new one alone did not.
  for (;;) {
    const index = ranges.findIndex(
      (other) =>
        other.fileKey === joined.fileKey &&
        other.startLine <= joined.endLine &&
        joined.startLine <= other.endLine,
    );
    if (index < 0) break;
    const [other] = ranges.splice(index, 1);
    at = Math.min(at, index);
    joined = {
      fileKey: joined.fileKey,
      startLine: Math.min(joined.startLine, other!.startLine),
      endLine: Math.max(joined.endLine, other!.endLine),
    };
  }
  ranges.splice(at, 0, joined);
}

/** The first quote, or a later one that can be linked when it cannot. */
function betterQuote(
  known: AiImportQuote | null | undefined,
  next: AiImportQuote | null,
): AiImportQuote | null {
  return known && (known.sceneId || !next?.sceneId) ? known : next;
}

/** Threads with the same name are one thread told in several places. */
export function buildThreads(
  found: Found<AiImportReplyThread>,
  tree: readonly AiImportTreeItem[],
  files: readonly AiImportFile[],
): AiImportThreadCandidate[] {
  const resolve = placeResolver(tree, files);
  const drafts = new Map<
    string,
    {
      name: string;
      sources: AiImportLineRange[];
      steps: AiImportThreadStep[];
    }
  >();
  for (const { fileKey, entry } of found) {
    const key = normalizeName(entry.name);
    const draft = drafts.get(key) ?? {
      name: entry.name,
      sources: [],
      steps: [],
    };
    drafts.set(key, draft);
    const { startLine, endLine } = entry;
    pushRange(draft.sources, { fileKey, startLine, endLine });
    for (const step of entry.steps) {
      const range = {
        fileKey,
        startLine: step.startLine,
        endLine: step.endLine,
      };
      // Every step's text is in the description, linked to a scene or not.
      pushRange(draft.sources, range);
      draft.steps.push({
        phase: step.phase as PlotPhaseType,
        place: step.place,
        range,
        sceneId: step.place ? resolve(step.place) : null,
      });
    }
  }
  return [...drafts.values()].map((draft) => ({
    id: crypto.randomUUID(),
    ...draft,
  }));
}

/** Link a quote only where the whole imported prose has it exactly once. */
export function buildForeshadows(
  found: Found<AiImportReplyForeshadow>,
  tree: readonly AiImportTreeItem[],
  files: readonly AiImportFile[],
): AiImportForeshadowCandidate[] {
  const byKey = new Map(files.map((file) => [file.key, file]));
  let bodies: { sceneId: string; blocks: TextBlock[] }[] | null = null;
  const locate = (quote: string): AiImportQuote | null => {
    if (!quote) return null;
    bodies ??= listScenes(tree).map((scene) => {
      const file = byKey.get(scene.range.fileKey)!;
      return {
        sceneId: scene.id,
        blocks: textBlocks(
          originalContent(sceneLines(file, scene), file.format),
        ),
      };
    });
    const places = bodies.flatMap(({ sceneId, blocks }) =>
      findIn(blocks, quote).map(() => sceneId),
    );
    return { text: quote, sceneId: places.length === 1 ? places[0]! : null };
  };
  const byTitle = new Map<string, AiImportForeshadowCandidate>();
  for (const { fileKey, entry } of found) {
    const range = {
      fileKey,
      startLine: entry.startLine,
      endLine: entry.endLine,
    };
    const key = normalizeName(entry.title);
    const existing = byTitle.get(key);
    const sources = [...(existing?.sources ?? [])];
    pushRange(sources, range);
    // The memo keeps the quote, also when it stands outside the entry's lines.
    for (const quote of [entry.setupQuote, entry.payoffQuote]) {
      if (!quote) continue;
      const lines = byKey.get(fileKey)!.lines;
      const has = ({ startLine, endLine }: AiImportLineRange): boolean =>
        lines
          .slice(startLine - 1, endLine)
          .some((line) => line.includes(quote));
      if (sources.some((known) => known.fileKey === fileKey && has(known))) {
        continue;
      }
      const line = lines.findIndex((text) => text.includes(quote)) + 1;
      if (line > 0)
        pushRange(sources, { fileKey, startLine: line, endLine: line });
    }
    byTitle.set(key, {
      id: existing?.id ?? crypto.randomUUID(),
      title: existing?.title ?? entry.title,
      sources,
      setup: betterQuote(existing?.setup, locate(entry.setupQuote)),
      payoff: betterQuote(existing?.payoff, locate(entry.payoffQuote)),
    });
  }
  return [...byTitle.values()];
}

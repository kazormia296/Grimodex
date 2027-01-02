import { centralSchema } from "@/features/editor/document/readStoredBody";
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

function textBlocks(content: string): TextBlock[] {
  if (content === "{}") return [];
  const blocks: TextBlock[] = [];
  centralSchema()
    .nodeFromJSON(JSON.parse(content))
    .descendants((node, position) => {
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
  /^(?:第\d+[章話節部幕回巻]|(?:chapter|part|scene|episode)\d+)/u;

function placeKey(title: string): string {
  return normalizeName(kanjiNumbersToDigits(title));
}

/**
 * Resolve a chapter or scene name to the one scene it means. `第3章` also means
 * the chapter titled `第三章 帰還`. Two possible scenes mean none.
 */
function placeResolver(
  tree: readonly AiImportTreeItem[],
  files: readonly AiImportFile[],
): (place: string) => string | null {
  const named: { key: string; sceneId: string }[] = [];
  const visit = (items: readonly AiImportTreeItem[]): void => {
    for (const item of items) {
      const first =
        item.kind === "scene" ? item.id : listScenes(item.children)[0]?.id;
      if (first) named.push({ key: placeKey(item.title), sceneId: first });
      if (item.kind === "folder") visit(item.children);
    }
  };
  visit(tree);
  for (const scene of listScenes(tree)) {
    const file = files.find(({ key }) => key === scene.range.fileKey);
    const heading = file && openingHeading(file, scene);
    if (heading) named.push({ key: placeKey(heading), sceneId: scene.id });
  }
  return (place) => {
    const key = placeKey(place);
    const only = (matches: readonly { sceneId: string }[]): string | null => {
      const ids = new Set(matches.map(({ sceneId }) => sceneId));
      return ids.size === 1 ? [...ids][0]! : null;
    };
    const exact = named.filter((item) => item.key === key);
    if (exact.length > 0) return only(exact);
    if (PLACE_NUMBER.exec(key)?.[0] !== key) return null;
    return only(
      named.filter((item) => PLACE_NUMBER.exec(item.key)?.[0] === key),
    );
  };
}

type Found<T> = readonly { readonly fileKey: string; readonly entry: T }[];

function pushRange(ranges: AiImportLineRange[], range: AiImportLineRange) {
  const repeated = ranges.some(
    (other) =>
      other.fileKey === range.fileKey &&
      other.startLine <= range.startLine &&
      other.endLine >= range.endLine,
  );
  if (!repeated) ranges.push(range);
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
    byTitle.set(key, {
      id: existing?.id ?? crypto.randomUUID(),
      title: existing?.title ?? entry.title,
      sources,
      setup: existing?.setup ?? locate(entry.setupQuote),
      payoff: existing?.payoff ?? locate(entry.payoffQuote),
    });
  }
  return [...byTitle.values()];
}

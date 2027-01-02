import { listScenes } from "./aiImportPartition";
import type { AiImportRunResult } from "./aiImportRun";
import type {
  AiImportCandidates,
  AiImportCodexType,
  AiImportFile,
  AiImportQuote,
  AiImportTreeItem,
} from "./aiImportTypes";

export interface AiImportEdit {
  readonly title?: string;
  readonly type?: AiImportCodexType;
}

export interface AiImportReview {
  readonly result: AiImportRunResult;
  readonly unselected: ReadonlySet<string>;
  readonly edits: ReadonlyMap<string, AiImportEdit>;
}

/**
 * Everything starts selected, except whole files that are mostly extracted or
 * that the author chose not to analyse. A file the AI alone called irrelevant
 * stays selected, so the AI cannot drop the author's text.
 */
export function createAiImportReview(
  result: AiImportRunResult,
  files: readonly AiImportFile[],
): AiImportReview {
  const size = new Map(
    files.map(({ key, lines }) => [
      key,
      lines.reduce((sum, line) => sum + line.trim().length, 0),
    ]),
  );
  return {
    result,
    edits: new Map(),
    unselected: new Set(
      result.notes
        .filter(
          ({ wholeFile, range }) =>
            wholeFile &&
            (result.authorIgnored.has(range.fileKey) ||
              (result.uncoveredChars.get(range.fileKey) ?? 0) <
                (size.get(range.fileKey) ?? 0) / 2),
        )
        .map(({ id }) => id),
    ),
  };
}

export function toggleCandidates(
  review: AiImportReview,
  ids: readonly string[],
  selected: boolean,
): AiImportReview {
  const unselected = new Set(review.unselected);
  for (const id of ids) {
    if (selected) unselected.delete(id);
    else unselected.add(id);
  }
  return { ...review, unselected };
}

export function editCandidate(
  review: AiImportReview,
  id: string,
  edit: AiImportEdit,
): AiImportReview {
  const edits = new Map(review.edits);
  edits.set(id, { ...edits.get(id), ...edit });
  return { ...review, edits };
}

/** What will be saved: the selected candidates with the author's edits. */
export function selectedCandidates(review: AiImportReview): AiImportCandidates {
  const { result, unselected, edits } = review;
  const isSelected = ({ id }: { id: string }): boolean => !unselected.has(id);
  const titleOf = (item: { id: string; title: string }): string =>
    edits.get(item.id)?.title?.trim() || item.title;

  // A folder is kept only for the scenes that stay under it.
  function pick(items: readonly AiImportTreeItem[]): AiImportTreeItem[] {
    return items.flatMap((item): AiImportTreeItem[] => {
      if (item.kind === "scene") {
        return isSelected(item) ? [{ ...item, title: titleOf(item) }] : [];
      }
      const children = pick(item.children);
      const emptied = children.length === 0 && listScenes([item]).length > 0;
      return emptied || !isSelected(item)
        ? []
        : [{ ...item, title: titleOf(item), children }];
    });
  }

  const tree = pick(result.tree);
  const scenes = new Set(listScenes(tree).map(({ id }) => id));
  // A link needs its scene; without it the text is still in the description.
  const link = (sceneId: string | null): string | null =>
    sceneId !== null && scenes.has(sceneId) ? sceneId : null;
  const linkQuote = (quote: AiImportQuote | null): AiImportQuote | null =>
    quote && { ...quote, sceneId: link(quote.sceneId) };
  return {
    // Chapters that hold only a heading come along with the prose, not alone.
    tree: listScenes(tree).length > 0 ? tree : [],
    threads: result.threads.filter(isSelected).map((thread) => ({
      ...thread,
      name: titleOf({ id: thread.id, title: thread.name }),
      steps: thread.steps.map((step) => ({
        ...step,
        sceneId: link(step.sceneId),
      })),
    })),
    foreshadows: result.foreshadows.filter(isSelected).map((foreshadow) => ({
      ...foreshadow,
      title: titleOf(foreshadow),
      setup: linkQuote(foreshadow.setup),
      payoff: linkQuote(foreshadow.payoff),
    })),
    codex: result.codex.filter(isSelected).map((entry) => ({
      ...entry,
      name: edits.get(entry.id)?.title?.trim() || entry.name,
      type: edits.get(entry.id)?.type ?? entry.type,
    })),
    notes: result.notes
      .filter(isSelected)
      .map((note) => ({ ...note, title: titleOf(note) })),
    snippets: result.snippets
      .filter(isSelected)
      .map((snippet) => ({ ...snippet, title: titleOf(snippet) })),
  };
}

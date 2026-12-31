import {
  Extension,
  type Command,
  type CommandProps,
  type RawCommands,
} from "@tiptap/core";
import { Plugin, PluginKey, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import { phaseCopyPlugin } from "./phaseBodyCopy";
import { flattenParagraph, flatRangeToPm } from "./reorder/paragraphFlat";
import type { ParagraphFlat } from "./reorder/types";
import { META_SKIP } from "./TrashBinCapturePlugin";

export interface FindReplaceStorage {
  query: string;
  caseSensitive: boolean;
  useRegex: boolean;
  currentIndex: number;
  matches: Array<{ from: number; to: number }>;
  /** true when useRegex=true and the pattern is syntactically invalid */
  regexError: boolean;
}

const pluginKey = new PluginKey<DecorationSet>("findReplace");

type FindMatch = FindReplaceStorage["matches"][number];

interface FindReplacePluginMeta {
  matches: FindMatch[];
  currentIndex: number;
}

/**
 * Scroll the DOM element at the given ProseMirror position into view.
 *
 * Why: TipTap の `.scrollIntoView()` (= `tr.scrollIntoView()`) はエディタが
 * blur 状態（フォーカスは検索バー側）だと Editor の overflow:auto 親まで
 * 確実にスクロールが伝播しないため、DOM API で直接スクロールする。
 */
function scrollMatchIntoView(
  editor: import("@tiptap/core").Editor,
  pos: number,
): void {
  try {
    const { node } = editor.view.domAtPos(pos);
    const target: Element | null =
      node.nodeType === Node.ELEMENT_NODE
        ? (node as Element)
        : node.parentElement;
    if (target) {
      target.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  } catch {
    // domAtPos can throw if pos is out of range after a doc edit; ignore.
  }
}

function findCommand(
  run: (props: CommandProps, storage: FindReplaceStorage) => boolean,
): Command {
  return (props) => {
    const { editor, dispatch, tr } = props;
    const storage = editor.storage.findReplace;
    const handled = run(props, storage);
    // TipTap は空の transaction でも引用や見出しの後に空段落を足す。
    if (!tr.docChanged) tr.setMeta("skipTrailingNode", true);
    if (handled && dispatch) {
      const { matches, currentIndex } = storage;
      tr.setMeta(pluginKey, { matches, currentIndex });
      dispatch(tr);
    }
    return handled;
  };
}

function selectMatch({ commands, editor }: CommandProps, match: FindMatch) {
  // 別の transaction を発行せず、検索の装飾と選択を一緒に反映する。
  commands.setTextSelection(match);
  scrollMatchIntoView(editor, match.from);
}

// 親文字の内部は両側が同じ PM 位置。サロゲート対の内部も検索・置換の端にしない。
function isBoundary({ text, flatPmPos }: ParagraphFlat, offset: number) {
  return (
    flatPmPos[offset - 1] !== flatPmPos[offset] &&
    (text.codePointAt(offset - 1) ?? 0) <= 0xffff
  );
}

function collectBlockMatches(
  flat: ParagraphFlat,
  regex: RegExp,
  matches: FindMatch[],
) {
  const { text, flatPmPos } = flat;

  function scan(start: number, end: number) {
    const run = text.slice(start, end);
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(run)) !== null) {
      const from = start + match.index;
      const to = from + match[0].length;
      if (from === to || !isBoundary(flat, from) || !isBoundary(flat, to)) {
        // 空一致や親文字の部分一致で、次の有効な開始位置を飛ばさない。
        const point = run.codePointAt(match.index) ?? 0;
        regex.lastIndex = match.index + (point > 0xffff ? 2 : 1);
        continue;
      }
      matches.push(flatRangeToPm(flat, from, to));
    }
  }

  // 検索文字列に含まれない改行やメンションを置換に巻き込まない。
  let start = 0;
  for (let i = 1; i < text.length; i++) {
    if (flatPmPos[i] > flatPmPos[i - 1] + 1) {
      scan(start, i);
      start = i;
    }
  }
  scan(start, text.length);
}

function searchRegex(query: string, caseSensitive: boolean, useRegex: boolean) {
  const flags = caseSensitive ? "g" : "gi";
  const pattern = useRegex
    ? query
    : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  try {
    return new RegExp(pattern, `${flags}u`);
  } catch (error) {
    // 従来使えた \- など、u でのみ構文エラーになる式を受け付ける。
    if (!useRegex || !(error instanceof SyntaxError)) throw error;
    return new RegExp(pattern, flags);
  }
}

function buildMatches(
  doc: import("prosemirror-model").Node,
  query: string,
  caseSensitive: boolean,
  useRegex: boolean,
): { matches: FindMatch[]; regexError: boolean } {
  if (!query) return { matches: [], regexError: false };

  const matches: FindMatch[] = [];
  try {
    const regex = searchRegex(query, caseSensitive, useRegex);

    doc.descendants((node, pos) => {
      if (!node.isTextblock) return;
      collectBlockMatches(flattenParagraph(node, pos + 1), regex, matches);
      return false;
    });
  } catch {
    // Invalid regex pattern
    return { matches: [], regexError: useRegex };
  }

  return { matches, regexError: false };
}

// 置換後の文に出典や注釈を移さず、範囲全体に共通する装飾だけを残す。
const formattingMarks = new Set([
  "bold",
  "italic",
  "underline",
  "strike",
  "code",
  "emphasisDots",
  "tcy",
]);

function replaceMatch(
  tr: Transaction,
  { from, to }: FindMatch,
  replacement: string,
) {
  const { parent, parentOffset } = tr.doc.resolve(from);
  const matched = parent.cut(parentOffset, parentOffset + (to - from));
  const flat = flattenParagraph(matched, from);
  const { text, flatPmPos } = flat;
  if (!text || text === replacement) return;

  // 共通部分を残すと削除だけの step になっても、空文字への置換以外はゴミ箱に入れない。
  if (replacement) tr.setMeta(META_SKIP, true);

  // 共通の両端は元のノードに残す。親文字やサロゲート対は丸ごと比較する。
  const limit = Math.min(text.length, replacement.length);
  let prefix = 0;
  while (prefix < limit && text[prefix] === replacement[prefix]) prefix++;
  while (!isBoundary(flat, prefix)) prefix--;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    text.at(-1 - suffix) === replacement.at(-1 - suffix)
  ) {
    suffix++;
  }
  while (!isBoundary(flat, text.length - suffix)) suffix--;

  const start = flatPmPos[prefix] ?? to;
  const end = flatPmPos[text.length - suffix] ?? to;
  const middle = replacement.slice(prefix, replacement.length - suffix);
  if (!middle) {
    tr.delete(start, end);
    return;
  }

  const nodes = matched.content.content;
  const marks = nodes[0].marks.filter(
    (mark) =>
      formattingMarks.has(mark.type.name) &&
      nodes.every((node) => mark.isInSet(node.marks)),
  );
  tr.replaceWith(start, end, tr.doc.type.schema.text(middle, marks));
}

function buildDecorations(
  doc: import("prosemirror-model").Node,
  matches: ReadonlyArray<FindMatch>,
  currentIndex: number,
): DecorationSet {
  if (matches.length === 0) return DecorationSet.empty;
  return DecorationSet.create(
    doc,
    matches.map((match, index) =>
      Decoration.inline(match.from, match.to, {
        class: index === currentIndex ? "find-current" : "find-match",
      }),
    ),
  );
}

function resolveMappedCurrentIndex(
  transaction: Transaction,
  previousMatches: ReadonlyArray<FindMatch>,
  previousIndex: number,
  nextMatches: ReadonlyArray<FindMatch>,
): number {
  if (nextMatches.length === 0) return 0;
  const previousCurrent = previousMatches[previousIndex];
  if (!previousCurrent) {
    return Math.min(Math.max(previousIndex, 0), nextMatches.length - 1);
  }

  const mappedFrom = transaction.mapping.map(previousCurrent.from, 1);
  const exactIndex = nextMatches.findIndex(
    (match) => match.from === mappedFrom,
  );
  if (exactIndex >= 0) return exactIndex;

  let nearestIndex = 0;
  let nearestDistance = Number.POSITIVE_INFINITY;
  nextMatches.forEach((match, index) => {
    const distance = Math.abs(match.from - mappedFrom);
    if (distance < nearestDistance) {
      nearestIndex = index;
      nearestDistance = distance;
    }
  });
  return nearestIndex;
}

function replacesEntireDocument(transaction: Transaction): boolean {
  const firstStep = transaction.steps[0];
  if (!firstStep) return false;

  let replacesEntireContent = false;
  firstStep.getMap().forEach((oldStart, oldEnd) => {
    if (oldStart === 0 && oldEnd === transaction.before.content.size) {
      replacesEntireContent = true;
    }
  });
  return replacesEntireContent;
}

/**
 * FindReplaceExtension — C-7: Find & Replace for TipTap editor
 * Manages search state and ProseMirror decorations for match highlighting.
 */
export const FindReplaceExtension = Extension.create<
  object,
  FindReplaceStorage
>({
  name: "findReplace",

  addStorage() {
    return {
      query: "",
      caseSensitive: false,
      useRegex: false,
      currentIndex: 0,
      matches: [],
      regexError: false,
    };
  },

  addCommands() {
    return {
      setFindQuery: (query) =>
        findCommand((props, storage) => {
          if (!props.dispatch) return true;
          storage.query = query;
          storage.currentIndex = 0;
          const { matches, regexError } = buildMatches(
            props.tr.doc,
            query,
            storage.caseSensitive,
            storage.useRegex,
          );
          storage.matches = matches;
          storage.regexError = regexError;
          if (matches.length > 0) selectMatch(props, matches[0]);
          return true;
        }),

      setFindOptions: (opts) =>
        findCommand(({ dispatch, tr }, storage) => {
          if (!dispatch) return true;
          if (opts.caseSensitive !== undefined)
            storage.caseSensitive = opts.caseSensitive;
          if (opts.useRegex !== undefined) storage.useRegex = opts.useRegex;
          const { matches, regexError } = buildMatches(
            tr.doc,
            storage.query,
            storage.caseSensitive,
            storage.useRegex,
          );
          storage.matches = matches;
          storage.regexError = regexError;
          storage.currentIndex = 0;
          return true;
        }),

      findNext: () =>
        findCommand((props, storage) => {
          if (storage.matches.length === 0) return false;
          if (!props.dispatch) return true;
          storage.currentIndex =
            (storage.currentIndex + 1) % storage.matches.length;
          selectMatch(props, storage.matches[storage.currentIndex]);
          return true;
        }),

      findPrev: () =>
        findCommand((props, storage) => {
          if (storage.matches.length === 0) return false;
          if (!props.dispatch) return true;
          storage.currentIndex =
            (storage.currentIndex - 1 + storage.matches.length) %
            storage.matches.length;
          selectMatch(props, storage.matches[storage.currentIndex]);
          return true;
        }),

      replaceOne: (replacement) =>
        findCommand(({ editor, dispatch, tr }, storage) => {
          if (storage.matches.length === 0) return false;
          const ask = phaseCopyPlugin.getState(editor.state);
          if (ask) {
            if (dispatch) ask();
            return false;
          }
          const match = storage.matches[storage.currentIndex];
          if (dispatch) {
            replaceMatch(tr, match, replacement);
            // Rebuild matches after replacement
            const { matches: newMatches, regexError } = buildMatches(
              tr.doc,
              storage.query,
              storage.caseSensitive,
              storage.useRegex,
            );
            const newIndex = Math.min(
              storage.currentIndex,
              Math.max(newMatches.length - 1, 0),
            );
            storage.matches = newMatches;
            storage.regexError = regexError;
            storage.currentIndex = newIndex;
          }
          return true;
        }),

      replaceAll: (replacement) =>
        findCommand(({ editor, dispatch, tr }, storage) => {
          if (storage.matches.length === 0) return false;
          const ask = phaseCopyPlugin.getState(editor.state);
          if (ask) {
            if (dispatch) ask();
            return false;
          }
          if (dispatch) {
            // 検索結果は文書順なので、後ろから置換して位置を保つ。
            for (let i = storage.matches.length - 1; i >= 0; i--) {
              replaceMatch(tr, storage.matches[i], replacement);
            }
            storage.matches = [];
            storage.currentIndex = 0;
          }
          return true;
        }),

      clearFind: () =>
        findCommand(({ dispatch }, storage) => {
          if (!dispatch) return true;
          storage.query = "";
          storage.matches = [];
          storage.currentIndex = 0;
          storage.regexError = false;
          return true;
        }),
    } as Partial<RawCommands>;
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        key: pluginKey,
        state: {
          init(_config, state) {
            const storage = editor.storage.findReplace as FindReplaceStorage;
            const { matches, regexError } = buildMatches(
              state.doc,
              storage.query,
              storage.caseSensitive,
              storage.useRegex,
            );
            const currentIndex =
              matches.length === 0
                ? 0
                : Math.min(
                    Math.max(storage.currentIndex, 0),
                    matches.length - 1,
                  );
            storage.matches = matches;
            storage.currentIndex = currentIndex;
            storage.regexError = regexError;
            return buildDecorations(state.doc, matches, currentIndex);
          },
          apply(tr, old) {
            const meta = tr.getMeta(pluginKey) as
              | FindReplacePluginMeta
              | undefined;
            if (!meta && tr.docChanged) {
              const storage = editor.storage.findReplace as FindReplaceStorage;
              if (!storage.query) {
                storage.matches = [];
                storage.currentIndex = 0;
                storage.regexError = false;
                return DecorationSet.empty;
              }

              const previousMatches = storage.matches;
              const previousIndex = storage.currentIndex;
              const { matches, regexError } = buildMatches(
                tr.doc,
                storage.query,
                storage.caseSensitive,
                storage.useRegex,
              );
              // A fresh document has no semantic position corresponding to the
              // previous scene's current result, so start from its first hit.
              // Do not use preventUpdate as the signal: Inline AI rollback uses
              // the same meta for partial edits that must preserve navigation.
              const currentIndex = replacesEntireDocument(tr)
                ? 0
                : resolveMappedCurrentIndex(
                    tr,
                    previousMatches,
                    previousIndex,
                    matches,
                  );
              storage.matches = matches;
              storage.currentIndex = currentIndex;
              storage.regexError = regexError;
              return buildDecorations(tr.doc, matches, currentIndex);
            }
            if (!meta) return old.map(tr.mapping, tr.doc);
            const { matches, currentIndex } = meta;
            return buildDecorations(tr.doc, matches, currentIndex);
          },
        },
        props: {
          decorations(state) {
            return this.getState(state);
          },
        },
      }),
    ];
  },
});

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    findReplace: {
      setFindQuery: (query: string) => ReturnType;
      setFindOptions: (
        opts: Partial<Pick<FindReplaceStorage, "caseSensitive" | "useRegex">>,
      ) => ReturnType;
      findNext: () => ReturnType;
      findPrev: () => ReturnType;
      replaceOne: (replacement: string) => ReturnType;
      replaceAll: (replacement: string) => ReturnType;
      clearFind: () => ReturnType;
    };
  }
  interface Storage {
    findReplace: FindReplaceStorage;
  }
}

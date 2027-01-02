import {
  Plugin,
  PluginKey,
  type Selection,
  type Transaction,
} from "@tiptap/pm/state";
import { Mapping, ReplaceStep } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { codexCompletionKey } from "../codexCompletion/CodexCompletionPlugin";
import type { CodexInlineReorderInfo } from "../reorder/types";
import { applyRubyToRange } from "../rubyRange";
import {
  createAppearsBefore,
  findAutoRuby,
  longestSurface,
  type AutoRubyEntry,
  type AutoRubyResult,
  type TypedRange,
} from "./autoRubyMatch";

/** 途中に打鍵以外の挿入があれば、その前後を別々に追う。 */
interface AutoRubyState {
  typed: TypedRange | null;
  ranges: TypedRange[];
}

/** keep：自分が付けたルビ。clear：見終えた。from：これより前は見終えた。 */
type AutoRubyMeta = "keep" | "clear" | { from: number };

export const autoRubyKey = new PluginKey<AutoRubyState>("autoRuby");

/** 直接の打鍵の後、付けるまでの間。 */
const TYPING_QUIET_MS = 30;
/**
 * 変換の確定の後、付けるまでの間。日本語の連続入力では確定の直後に次の変換が始まるので、
 * 静かになってから本文を変える（pendingForeshadowRefresh の COMPOSITION_QUIET_MS と同じ理由）。
 */
const COMPOSITION_QUIET_MS = 250;

export interface AutoRubyOptions {
  getEntries: () => readonly AutoRubyEntry[];
  isComposing: () => boolean;
  /** かなの別名を読みに使ってよいかを、この名前について聞いてよいか。 */
  shouldAsk: (entryId: string, surface: string) => boolean;
  onAsk: (ask: Extract<AutoRubyResult, { kind: "ask" }>) => void;
}

/** 範囲を増やすのは、変換の確定・名前の補完・キャレットでの直接入力だけ。 */
function isTyping(
  tr: Transaction,
  step: ReplaceStep,
  selection: Selection,
): boolean {
  const content = step.slice.content;
  if (
    tr.steps.length !== 1 ||
    content.childCount !== 1 ||
    !content.firstChild?.isText
  )
    return false;
  if (tr.getMeta("composition") !== undefined) return true;
  if (tr.getMeta(codexCompletionKey)?.type === "accept") return true;
  return (
    tr.isGeneric && step.from === selection.from && step.to === selection.to
  );
}

function pending(parts: TypedRange[]): AutoRubyState {
  const ranges: TypedRange[] = [];
  for (const { from, to } of parts.sort((a, b) => a.from - b.from)) {
    if (from >= to) continue;
    const last = ranges.at(-1);
    if (last && last.to >= from) last.to = Math.max(last.to, to);
    else ranges.push({ from, to });
  }
  const typed = ranges.length
    ? { from: ranges[0]!.from, to: ranges.at(-1)!.to }
    : null;
  return { typed, ranges };
}

/** 置換の両端を写すだけでは、置換された字まで打鍵に含まれてしまう。 */
function mapSurvivors(ranges: TypedRange[], tr: Transaction): TypedRange[] {
  for (const map of tr.mapping.maps) {
    if (!ranges.length) return [];
    ranges = ranges.flatMap(({ from, to }) => {
      const kept: TypedRange[] = [];
      let start = from;
      const keepUntil = (end: number) => {
        if (start < end) {
          kept.push({ from: map.map(start, 1), to: map.map(end, -1) });
        }
      };
      map.forEach((oldFrom, oldTo) => {
        if (oldTo <= from || oldFrom >= to) return;
        keepUntil(oldFrom);
        start = oldTo;
      });
      keepUntil(to);
      return kept;
    });
  }
  return ranges;
}

/** ブロックや文の移動は、通常の位置写像では削除と挿入に見える。 */
function movedRanges(ranges: TypedRange[], tr: Transaction): TypedRange[] {
  const moved: TypedRange[] = [];
  const move = (start: number, end: number, dest: number) => {
    for (const range of ranges) {
      const from = Math.max(start, range.from);
      const to = Math.min(end, range.to);
      if (from < to) {
        moved.push({ from: dest + from - start, to: dest + to - start });
      }
    }
  };
  const reorder = tr.getMeta("codexHighlightReorder") as
    | CodexInlineReorderInfo
    | { start: number; firstSize: number; secondSize: number }
    | undefined;
  if (reorder && "segments" in reorder) {
    for (const { oldFrom, oldTo, newFrom, newTo } of reorder.segments) {
      move(oldFrom, Math.min(oldTo, oldFrom + newTo - newFrom), newFrom);
    }
  } else if (reorder) {
    const { start, firstSize, secondSize } = reorder;
    move(start, start + firstSize, start + secondSize);
    move(start + firstSize, start + firstSize + secondSize, start);
  } else {
    // ビートの移動は同じノードを挿し直し、文字化は段落に同じ内容を渡す。
    const [first, second] = tr.steps;
    if (!(first instanceof ReplaceStep) || first.from === first.to)
      return moved;
    const beat = tr.before.nodeAt(first.from);
    if (beat?.type.name !== "sceneBeat") return moved;
    if (
      tr.steps.length === 2 &&
      first.slice.size === 0 &&
      second instanceof ReplaceStep &&
      second.slice.content.firstChild === beat &&
      second.slice.size === first.to - first.from
    ) {
      move(first.from, first.to, second.from);
    } else if (first.slice.content.firstChild?.content === beat.content) {
      move(first.from, first.from + beat.nodeSize, first.from);
    }
  }
  return moved;
}

function nextTyped(
  state: AutoRubyState,
  tr: Transaction,
  selection: Selection,
): AutoRubyState {
  const meta = tr.getMeta(autoRubyKey) as AutoRubyMeta | undefined;
  if (meta === "clear") return pending([]);
  if (typeof meta === "object") {
    return pending(
      state.ranges.map(({ from, to }) => ({
        from: Math.max(from, meta.from),
        to,
      })),
    );
  }
  if (!tr.docChanged) return state;
  if (meta === "keep") {
    return pending(
      state.ranges.map(({ from, to }) => ({
        from: tr.mapping.map(from, 1),
        to: tr.mapping.map(to, -1),
      })),
    );
  }
  const step = tr.steps[0];
  const typing = step instanceof ReplaceStep && isTyping(tr, step, selection);
  if (!state.typed && !typing) return state;
  const ranges = mapSurvivors(state.ranges, tr);
  if (typing) {
    ranges.push({ from: step.from, to: step.from + step.slice.size });
  } else if (state.typed) {
    ranges.push(...movedRanges(state.ranges, tr));
  }
  return pending(ranges);
}

/**
 * 自動ルビ：読みの登録された Codex の項目名を作者が打った時、その場面で最初の所にルビを付ける。
 *
 * appendTransaction では付けない。同じまとまりに programmaticInsert が入ると、AiEditedPlugin が
 * 打った字の「人の編集」の判定を止めてしまうため。打鍵が静まってから、別の transaction で付ける。
 */
export function createAutoRubyPlugin(
  options: AutoRubyOptions,
): Plugin<AutoRubyState> {
  return new Plugin<AutoRubyState>({
    key: autoRubyKey,
    state: {
      init: () => pending([]),
      apply: (tr, value, prev) => nextTyped(value, tr, prev.selection),
    },
    view(editorView) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let delay = TYPING_QUIET_MS;
      let blurred = false;
      let settling = false;

      const arm = () => {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          settling = true;
          try {
            settle(editorView);
          } finally {
            settling = false;
          }
        }, delay);
      };

      const settle = (view: EditorView) => {
        if (view.isDestroyed || options.isComposing()) return;
        delay = TYPING_QUIET_MS;
        const entries = options.getEntries();
        const mapping = new Mapping();
        const appearsBefore = createAppearsBefore(
          view.state.doc,
          entries,
          mapping,
        );
        // 1 回の入力に複数の名前が入ることがある（まとめて確定した時）。
        for (let guard = 0; guard < 50; guard++) {
          const state = autoRubyKey.getState(view.state);
          if (!state?.typed || !view.editable) return;
          const { selection, doc } = view.state;
          const { typed } = state;
          const left =
            blurred || selection.to < typed.from || selection.from > typed.to;
          let result: AutoRubyResult | null = null;
          for (const range of state.ranges) {
            result = findAutoRuby(
              doc,
              range,
              left ? null : Math.max(selection.from, typed.from),
              entries,
              options.shouldAsk,
              appearsBefore,
            );
            if (result) break;
          }
          if (result?.kind === "apply") {
            const applied = applyRubyToRange(
              view,
              result,
              result.reading,
              (tr) => {
                tr.setMeta(autoRubyKey, "keep" satisfies AutoRubyMeta);
                mapping.appendMapping(tr.mapping);
              },
            );
            if (applied) continue;
          }
          if (result?.kind === "ask") {
            // onAsk の後は shouldAsk が偽になるので、同じ名前で止まらずに次へ進む。
            options.onAsk(result);
            continue;
          }
          // 見終えた所は範囲から外す。長く打ち続けても、見直すのはキャレットの近くだけになる。
          const from = selection.from - longestSurface(entries);
          if (left || from > typed.from) {
            const meta: AutoRubyMeta = left ? "clear" : { from };
            view.dispatch(view.state.tr.setMeta(autoRubyKey, meta));
          }
          return;
        }
      };

      const onCompositionStart = () => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
      };
      const onCompositionEnd = () => {
        delay = COMPOSITION_QUIET_MS;
        arm();
      };
      const onKeyDown = () => {
        if (timer !== null) arm();
      };
      const onFocus = () => {
        blurred = false;
      };
      const onBlur = () => {
        blurred = true;
        if (autoRubyKey.getState(editorView.state)?.typed) arm();
      };
      const { dom } = editorView;
      dom.addEventListener("compositionstart", onCompositionStart);
      dom.addEventListener("compositionend", onCompositionEnd);
      dom.addEventListener("keydown", onKeyDown);
      dom.addEventListener("focus", onFocus);
      dom.addEventListener("blur", onBlur);

      return {
        update(view, prevState) {
          const typed = autoRubyKey.getState(view.state)?.typed;
          if (settling || !typed || options.isComposing()) return;
          if (
            view.state.doc !== prevState.doc ||
            !view.state.selection.eq(prevState.selection)
          ) {
            arm();
          }
        },
        destroy() {
          if (timer !== null) clearTimeout(timer);
          dom.removeEventListener("compositionstart", onCompositionStart);
          dom.removeEventListener("compositionend", onCompositionEnd);
          dom.removeEventListener("keydown", onKeyDown);
          dom.removeEventListener("focus", onFocus);
          dom.removeEventListener("blur", onBlur);
        },
      };
    },
  });
}

import {
  Plugin,
  PluginKey,
  type Selection,
  type Transaction,
} from "@tiptap/pm/state";
import { Mapping, ReplaceStep } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { applyRubyToRange } from "../rubyRange";
import {
  createAppearsBefore,
  findAutoRuby,
  longestSurface,
  type AutoRubyEntry,
  type AutoRubyResult,
  type TypedRange,
} from "./autoRubyMatch";

/** 打った範囲。無い時は、自動ルビの対象が無い。 */
interface AutoRubyState {
  typed: TypedRange | null;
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

/** 変換中の置き換えか、キャレットでの直接入力だけを拾う。 */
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
  return (
    tr.isGeneric && step.from === selection.from && step.to === selection.to
  );
}

function nextTyped(
  typed: TypedRange | null,
  tr: Transaction,
  selection: Selection,
): TypedRange | null {
  const meta = tr.getMeta(autoRubyKey) as AutoRubyMeta | undefined;
  if (meta === "clear") return null;
  if (typeof meta === "object") {
    return typed && meta.from < typed.to
      ? { from: Math.max(typed.from, meta.from), to: typed.to }
      : null;
  }
  if (!tr.docChanged) return typed;
  if (meta === "keep") {
    return typed && mapRange(typed, tr.mapping);
  }

  let range = typed;
  for (const step of tr.steps) {
    const map = step.getMap();
    let changes = false;
    map.forEach(() => {
      changes = true;
    });
    // 作者の印や書式だけの変更は、字も位置も変えない。
    if (!changes) continue;
    if (!(step instanceof ReplaceStep)) return null;
    range = range && mapRange(range, map);
    // 改行は打った範囲を増やさず、直前の名前から離れたことだけを伝える。
    if (
      step.slice.openStart &&
      step.from === step.to &&
      !step.slice.content.textBetween(0, step.slice.content.size)
    )
      continue;
    if (!isTyping(tr, step, selection)) return null;
    const from = map.map(step.from, -1);
    const to = map.map(step.to, 1);
    range =
      range && from <= range.to && to >= range.from
        ? { from: Math.min(from, range.from), to: Math.max(to, range.to) }
        : { from, to };
  }
  return range;
}

function mapRange(
  range: TypedRange,
  mapping: { map(pos: number, assoc?: number): number },
): TypedRange | null {
  const from = mapping.map(range.from, 1);
  const to = mapping.map(range.to, -1);
  return from < to ? { from, to } : null;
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
      init: () => ({ typed: null }),
      apply: (tr, value, prev) => {
        const typed = nextTyped(value.typed, tr, prev.selection);
        return typed === value.typed ? value : { typed };
      },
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
          const typed = autoRubyKey.getState(view.state)?.typed;
          if (!typed || !view.editable) return;
          const { selection, doc } = view.state;
          const left =
            blurred || selection.to < typed.from || selection.from > typed.to;
          const result = findAutoRuby(
            doc,
            typed,
            left ? null : Math.max(selection.from, typed.from),
            entries,
            options.shouldAsk,
            appearsBefore,
          );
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

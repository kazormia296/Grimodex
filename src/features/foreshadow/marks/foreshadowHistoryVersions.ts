import { isHistoryTransaction } from "@tiptap/pm/history";
import type { Mark } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { RemoveMarkStep } from "@tiptap/pm/transform";
import { HISTORY_RESET_META } from "../../editor/document/historyReset.js";

/** 版の取込みが「この画面が保存で受け取った版」（foreshadowId → version）を載せる meta。 */
export const FORESHADOW_VERSIONS_META = "foreshadowVersions";

type Versions = ReadonlyMap<string, number>;

const key = new PluginKey<Versions>("foreshadowHistoryVersions");

const isForeshadowMark = (mark: Mark) =>
  mark.type.name === "foreshadowSetup" || mark.type.name === "foreshadowPayoff";

/** 取り消しかやり直しか。分割の写しが履歴を空にする操作は、同じ meta を持つので除く。 */
const isUndoOrRedo = (tr: Transaction) =>
  isHistoryTransaction(tr) && tr.getMeta(HISTORY_RESET_META) !== true;

/** 版を除いて同じ印か。 */
const sameAnchor = (a: Mark, b: Mark) =>
  a.type === b.type &&
  a.attrs.foreshadowId === b.attrs.foreshadowId &&
  a.attrs.setupId === b.attrs.setupId;

/** 履歴の「印を外す」段が、版だけが違うために外し損ねた印を外す。 */
function removeMissedMarks(
  tr: Transaction,
  history: Transaction,
  later: readonly Transaction[],
): void {
  history.steps.forEach((step, index) => {
    if (!(step instanceof RemoveMarkStep) || !isForeshadowMark(step.mark)) {
      return;
    }
    const toCurrent = (pos: number) =>
      later.reduce(
        (mapped, next) => next.mapping.map(mapped),
        history.mapping.slice(index + 1).map(pos),
      );
    history.docs[index]!.nodesBetween(step.from, step.to, (node, pos) => {
      for (const mark of node.marks) {
        if (!sameAnchor(mark, step.mark) || mark.eq(step.mark)) continue;
        tr.removeMark(
          toCurrent(Math.max(pos, step.from)),
          toCurrent(Math.min(pos + node.nodeSize, step.to)),
          mark,
        );
      }
    });
  });
}

/** 戻ってきた古い版の印を、受け取り済みの版へ上げる（下げることはしない）。 */
function raiseStaleVersions(tr: Transaction, known: Versions): void {
  if (known.size === 0) return;
  const stale: { from: number; to: number; mark: Mark; version: number }[] = [];
  tr.doc.descendants((node, pos) => {
    if (!node.isInline) return;
    for (const mark of node.marks) {
      if (!isForeshadowMark(mark)) continue;
      const version = known.get(mark.attrs.foreshadowId as string);
      const own = mark.attrs.baseVersion as unknown;
      if (version !== undefined && typeof own === "number" && own < version) {
        stale.push({ from: pos, to: pos + node.nodeSize, mark, version });
      }
    }
  });
  for (const { from, to, mark, version } of stale) {
    tr.removeMark(from, to, mark).addMark(
      from,
      to,
      mark.type.create({ ...mark.attrs, baseVersion: version }),
    );
  }
}

/**
 * 伏線の印の版は、次の保存の照合に使う記帳で、取り消しの対象ではない。版の取込みは
 * 履歴に入れないので、取り消し・やり直しは古い版の印を戻したり、新しい版の印を
 * 外し損ねたりする。その直後にだけ直す。版は DB から読まず、この画面が受け取った
 * ものだけを使う（別の画面が変えた伏線は、今までどおり保存の照合で止まる）。
 */
export function foreshadowHistoryVersionsPlugin(): Plugin<Versions> {
  return new Plugin<Versions>({
    key,
    state: {
      init: () => new Map(),
      apply: (tr, known) => {
        const next = tr.getMeta(FORESHADOW_VERSIONS_META) as
          | Versions
          | undefined;
        return next ? new Map([...known, ...next]) : known;
      },
    },
    appendTransaction(transactions, _oldState, newState) {
      if (!transactions.some(isUndoOrRedo)) return null;
      const tr = newState.tr;
      transactions.forEach((history, index) => {
        if (!isUndoOrRedo(history)) return;
        removeMissedMarks(tr, history, transactions.slice(index + 1));
      });
      raiseStaleVersions(tr, key.getState(newState)!);
      return tr.steps.length > 0 ? tr.setMeta("addToHistory", false) : null;
    },
  });
}

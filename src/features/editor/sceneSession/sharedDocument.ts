/**
 * 同じ場面を出す複数の画面の間で、本文の変更を中継し、元に戻す記録を場面で 1 つにする。
 *
 * 画面の editor は記録を持たない。画面の変更は 1 transaction ずつ、画面を持たない本体
 * （文書と prosemirror-history だけの state）に写して記録し、他の画面にも当てる。
 * 元に戻す・やり直しは本体で行い、出た変更を要求した画面に undo として当てる。
 *
 * 日本語の変換中の画面には、反対側の変更を当てずに溜め、変換が終わって静止した後に
 * 1 回の置き換えで追いつかせる（`holdWhileComposing`）。溜めている間の画面の文書は
 * 古いので、保存などで本文を読む時は `toJSON()`（本体）から読む。
 */
import type { Editor } from "@tiptap/core";
import type * as PmHistory from "@tiptap/pm/history";
import type * as PmModel from "@tiptap/pm/model";
import type * as PmState from "@tiptap/pm/state";
import type * as PmTransform from "@tiptap/pm/transform";

type Node = PmModel.Node;
type Step = PmTransform.Step;
type Selection = PmState.Selection;
type Transaction = PmState.Transaction;
type Command = PmState.Command;

/**
 * 実行時の依存。この file は値を import しない（型だけ）。呼び手が渡す。
 *
 * 理由：この file は、同じ場面を 2 つの画面が出した時にだけ読み込む（動的 import）。
 * 遅延 chunk が ProseMirror の部品や他の module を import すると、それらが起動時の
 * chunk から別の chunk に割れ、起動時の読込みが増える（試作で +2,331 byte、依存を
 * 渡す形は +431 byte。docs/plans/unplaced-beats-c-first-stage.md の 5 節）。
 * 値の束ねは `sharedDocumentDeps.ts`。
 */
export interface SharedDocumentDeps {
  history: typeof PmHistory.history;
  undo: typeof PmHistory.undo;
  redo: typeof PmHistory.redo;
  EditorState: typeof PmState.EditorState;
  Plugin: typeof PmState.Plugin;
  PluginKey: typeof PmState.PluginKey;
  Selection: typeof PmState.Selection;
  Node: typeof PmModel.Node;
  Mapping: typeof PmTransform.Mapping;
  ReplaceStep: typeof PmTransform.ReplaceStep;
  Step: typeof PmTransform.Step;
  Transform: typeof PmTransform.Transform;
  /** 生成中の block への書込みの印（`GeneratedProseBlockNode` の `BEAT_STREAM_META`）。 */
  BEAT_STREAM_META: string;
  /** ごみ箱の捕捉を飛ばす印（`TrashBinCapturePlugin` の `META_SKIP`）。 */
  META_SKIP: string;
}

const MIRROR = "grimodexPeerRelay";
const DOC_UNDO = "grimodexDocUndo";

type Recorded = {
  steps: Step[];
  time: number;
  addToHistory: boolean;
  composition: unknown;
  closeHistory: boolean;
  appended: boolean;
  fromDocument: boolean;
  /** 打った画面の、変更前の選択。元に戻した時の caret を 1 画面と同じにする。 */
  selectionBefore: ReturnType<Selection["toJSON"]>;
  /** 各 step を当てる前の、打った画面の文書。写しを溜めている画面の位置の読み替え用。 */
  docs: Node[];
};

/**
 * 画面の文書と本体の文書の違いを 1 つの範囲とみる（違いが 2 か所に分かれると間も違いに
 * 含める。追いつかせる時だけに使う）。違いが無ければ null。
 */
function difference(pane: Node, model: Node) {
  const start = pane.content.findDiffStart(model.content);
  if (start === null) return null;
  let { a: paneEnd, b: modelEnd } = pane.content.findDiffEnd(model.content)!;
  const overlap = start - Math.min(paneEnd, modelEnd);
  if (overlap > 0) {
    paneEnd += overlap;
    modelEnd += overlap;
  }
  return { start, paneEnd, modelEnd };
}

/**
 * 画面の step を、まだ画面に当てていない相手の step（pending）の後ろの座標に読み替える。
 * 挿入だけの step は、同じ位置では相手の文の前に置く。置き換えの範囲の中に相手の文が
 * 入っていた時は、後ろに入れ直す（reinserted が真）。
 */
function overPending(
  local: Step,
  pending: Step[],
  model: Node,
  { Mapping, ReplaceStep, Transform }: SharedDocumentDeps,
): { steps: Step[]; reinserted: boolean } {
  const mapping = new Mapping(pending.map((step) => step.getMap()));
  const insertion =
    local instanceof ReplaceStep && local.from === local.to ? local : null;
  if (insertion) {
    const at = mapping.map(insertion.from, -1);
    return {
      steps: [new ReplaceStep(at, at, insertion.slice)],
      reinserted: false,
    };
  }
  const mapped = local.map(mapping);
  if (!mapped) return { steps: [], reinserted: false };
  if (!(mapped instanceof ReplaceStep)) {
    return { steps: [mapped], reinserted: false };
  }
  const inside: { from: number; to: number }[] = [];
  pending.forEach((step, i) => {
    const rest = new Mapping(pending.slice(i + 1).map((x) => x.getMap()));
    step.getMap().forEach((_oldFrom, _oldTo, from, to) => {
      const range = { from: rest.map(from, 1), to: rest.map(to, -1) };
      if (
        range.from < range.to &&
        mapped.from < range.from &&
        range.to < mapped.to
      ) {
        inside.push(range);
      }
    });
  });
  if (inside.length === 0) return { steps: [mapped], reinserted: false };
  const tr = new Transform(model);
  tr.step(mapped);
  let at = mapped.getMap().map(mapped.to, -1);
  for (const range of inside) {
    const slice = model.slice(range.from, range.to);
    tr.replace(at, at, slice);
    at += slice.size;
  }
  return { steps: [...tr.steps], reinserted: true };
}

/**
 * 相手の step（pending）を、画面の step（local）の後ろに載せ替える。
 * prosemirror-collab の rebaseSteps と同じ手順で、依存は transform だけ。
 */
function rebasePending(
  pending: Step[],
  local: Step,
  paneDoc: Node,
  { Transform }: SharedDocumentDeps,
): Step[] {
  let doc = paneDoc;
  const inverted: Step[] = [];
  for (const step of pending) {
    inverted.push(step.invert(doc));
    doc = step.apply(doc).doc!;
  }
  const tr = new Transform(doc);
  for (let i = inverted.length - 1; i >= 0; i--) tr.step(inverted[i]!);
  tr.step(local);
  const result: Step[] = [];
  let mapFrom = pending.length;
  for (const step of pending) {
    const mapped = step.map(tr.mapping.slice(mapFrom));
    mapFrom--;
    if (mapped && !tr.maybeStep(mapped).failed) {
      // 型に出ていない内部の口（prosemirror-collab も使う）。
      (
        tr.mapping as unknown as { setMirror(n: number, m: number): void }
      ).setMirror(mapFrom, tr.steps.length - 1);
      result.push(mapped);
    }
  }
  return result;
}

/** 変換が終わってから、次の変換が始まらないのを確かめて追いつくまでの静止。 */
const QUIET_MS = 300;

export function createSharedDocument(
  first: Editor,
  deps: SharedDocumentDeps,
  { holdWhileComposing = false }: { holdWhileComposing?: boolean } = {},
) {
  const {
    history,
    undo,
    redo,
    EditorState,
    Plugin,
    PluginKey,
    Selection,
    Node,
    Mapping,
    ReplaceStep,
    Step,
    BEAT_STREAM_META,
    META_SKIP,
  } = deps;
  // 最初の画面がそれまで持っていた記録を引き継ぐ。分割で同じ場面を開くまで
  // 本体を作らない（遅延読込みにする）ため。
  const carried = first.state.plugins.find(
    (plugin) => (plugin as unknown as { key: string }).key === "history$",
  );
  let model = carried
    ? first.state.reconfigure({ plugins: [carried] })
    : EditorState.create({
        schema: first.schema,
        doc: first.state.doc,
        plugins: [history()],
      });
  const panes = new Map<Editor, () => void>();
  const failures: string[] = [];
  let undoRoot: Transaction | null = null;
  /** 変換中なので写しを溜めている画面と、まだ当てていない相手の step。 */
  const held = new Map<Editor, Step[]>();
  let holds = 0;

  /** 変換が終わった画面を、本体の文書に追いつかせる。 */
  function release(pane: Editor) {
    if (pane.isDestroyed || pane.view.composing || !held.has(pane)) return;
    // 当てる内容は step の列でなく本体との違いにする（読み替えがずれても一致する）。
    held.delete(pane);
    const diff = difference(pane.state.doc, model.doc);
    if (!diff) return;
    const doc = Node.fromJSON(pane.schema, model.doc.toJSON());
    const tr = pane.state.tr.replace(
      diff.start,
      diff.paneEnd,
      doc.slice(diff.start, diff.modelEnd),
    );
    tr.setMeta(MIRROR, true)
      .setMeta("addToHistory", false)
      .setMeta("programmaticInsert", true)
      .setMeta(BEAT_STREAM_META, true)
      .setMeta(META_SKIP, true)
      .setMeta("preventUpdate", true);
    pane.view.dispatch(tr);
  }

  function mirror(to: Editor, steps: Step[], historyMeta: unknown) {
    if (holdWhileComposing && (to.view.composing || held.has(to))) {
      const pending = held.get(to) ?? [];
      pending.push(
        ...steps.map((step) => Step.fromJSON(to.schema, step.toJSON())),
      );
      held.set(to, pending);
      holds += 1;
      return;
    }
    const tr = to.state.tr;
    for (const step of steps) {
      tr.step(Step.fromJSON(to.schema, step.toJSON()));
    }
    tr.setMeta(MIRROR, true)
      .setMeta("addToHistory", false)
      .setMeta("programmaticInsert", true)
      .setMeta(BEAT_STREAM_META, true)
      .setMeta("preventUpdate", true);
    // undo の写しは、受け手にも undo と見せる（ごみ箱の捕捉の取り消し）。
    if (historyMeta) tr.setMeta("history$", historyMeta);
    else tr.setMeta(META_SKIP, true);
    to.view.dispatch(tr);
  }

  function attach(pane: Editor) {
    pane.unregisterPlugin("history");
    const queue: Recorded[] = [];
    const tapKey = new PluginKey("grimodexDocTap");
    pane.registerPlugin(
      new Plugin({
        key: tapKey,
        state: {
          init: () => null,
          apply(tr, _value, oldState) {
            const root: Transaction = tr.getMeta("appendedTransaction") ?? tr;
            if (root.getMeta(MIRROR)) {
              if (root !== tr && tr.docChanged) failures.push("echo");
              return null;
            }
            const closeHistory = Boolean(tr.getMeta("closeHistory$"));
            if (tr.steps.length === 0 && !closeHistory) return null;
            queue.push({
              steps: [...tr.steps],
              time: tr.time,
              addToHistory:
                tr.getMeta("addToHistory") !== false &&
                root.getMeta("addToHistory") !== false,
              composition: tr.getMeta("composition"),
              closeHistory,
              appended: root !== tr,
              fromDocument: root === tr && Boolean(tr.getMeta(DOC_UNDO)),
              selectionBefore: oldState.selection.toJSON(),
              docs: [...tr.docs],
            });
            return null;
          },
        },
      }),
    );
    const flush = () => {
      const records = queue.splice(0);
      if (records.length === 0) return;
      let rootTr: Transaction | null = null;
      const applied: Step[] = [];
      for (const record of records) {
        if (record.fromDocument) {
          rootTr = undoRoot;
          continue;
        }
        // 記録は直前の選択を覚える。本体の選択を、打った画面の選択に合わせる。
        let selection = record.selectionBefore;
        const waiting = held.get(pane);
        if (waiting && selection.type === "text") {
          const map = new Mapping(waiting.map((step) => step.getMap()));
          selection = {
            ...selection,
            anchor: map.map(selection["anchor"] as number, -1),
            head: map.map(selection["head"] as number, -1),
          };
        }
        model = model.apply(
          model.tr.setSelection(Selection.fromJSON(model.doc, selection)),
        );
        const tr = model.tr;
        record.steps.forEach((step, i) => {
          const local = Step.fromJSON(model.schema, step.toJSON());
          const pending = held.get(pane);
          const over = pending
            ? overPending(local, pending, tr.doc, deps)
            : { steps: [local], reinserted: false };
          for (const next of over.steps) {
            const own = Step.fromJSON(model.schema, next.toJSON());
            tr.step(own);
            applied.push(own);
          }
          if (!pending) return;
          const before = record.docs[i]!;
          const own = Step.fromJSON(before.type.schema, step.toJSON());
          if (!over.reinserted) {
            held.set(pane, rebasePending(pending, own, before, deps));
            return;
          }
          // 入れ直した後は、違いを 1 つの置き換えにまとめて持ち直す。
          const after = own.apply(before).doc!;
          const target = Node.fromJSON(after.type.schema, tr.doc.toJSON());
          const diff = difference(after, target);
          held.set(
            pane,
            diff
              ? [
                  new ReplaceStep(
                    diff.start,
                    diff.paneEnd,
                    target.slice(diff.start, diff.modelEnd),
                  ),
                ]
              : [],
          );
        });
        tr.setTime(record.time);
        if (!record.addToHistory) tr.setMeta("addToHistory", false);
        if (record.composition !== undefined) {
          tr.setMeta("composition", record.composition);
        }
        if (record.closeHistory) tr.setMeta("closeHistory$", true);
        if (record.appended && rootTr) {
          tr.setMeta("appendedTransaction", rootTr);
        } else {
          rootTr = tr;
        }
        model = model.apply(tr);
      }
      const steps = records.some((r) => r.fromDocument)
        ? records.flatMap((r) => r.steps)
        : applied;
      if (steps.length === 0) return;
      const historyMeta = records.some((r) => r.fromDocument)
        ? undoRoot?.getMeta("history$")
        : undefined;
      for (const peer of panes.keys()) {
        if (peer !== pane) mirror(peer, steps, historyMeta);
      }
    };
    pane.on("transaction", flush);
    // 変換が終わっても、次の変換がすぐ始まる間は追いつかせない（日本語の連続入力）。
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const onCompositionStart = () => clearTimeout(quiet);
    const onCompositionEnd = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => release(pane), QUIET_MS);
    };
    const dom = pane.view.dom;
    dom.addEventListener("compositionstart", onCompositionStart);
    dom.addEventListener("compositionend", onCompositionEnd);
    dom.addEventListener("blur", onCompositionEnd);
    panes.set(pane, () => {
      pane.off("transaction", flush);
      if (!pane.isDestroyed) pane.unregisterPlugin(tapKey);
      clearTimeout(quiet);
      dom.removeEventListener("compositionstart", onCompositionStart);
      dom.removeEventListener("compositionend", onCompositionEnd);
      dom.removeEventListener("blur", onCompositionEnd);
      held.delete(pane);
    });
  }

  function run(pane: Editor, command: Command): boolean {
    // 溜めている画面の文書は古い。先に追いつかせる。変換中なら戻さない。
    if (held.has(pane)) {
      if (pane.view.composing) return false;
      release(pane);
    }
    // やり直しは「戻した時の caret」を覚える。要求した画面の選択に合わせる。
    model = model.apply(
      model.tr.setSelection(
        Selection.fromJSON(model.doc, pane.state.selection.toJSON()),
      ),
    );
    return command(model, (documentTr) => {
      model = model.apply(documentTr);
      undoRoot = documentTr;
      const tr = pane.state.tr;
      for (const step of documentTr.steps) {
        tr.step(Step.fromJSON(pane.schema, step.toJSON()));
      }
      // 戻した場所へ、要求した画面の caret を動かす（1 画面の時と同じ）。
      tr.setSelection(
        Selection.fromJSON(tr.doc, documentTr.selection.toJSON()),
      ).scrollIntoView();
      tr.setMeta("history$", documentTr.getMeta("history$"))
        .setMeta(DOC_UNDO, true)
        .setMeta("addToHistory", false);
      pane.view.dispatch(tr);
    });
  }

  return {
    attach,
    detach(pane: Editor) {
      panes.get(pane)?.();
      panes.delete(pane);
    },
    undo: (pane: Editor) => run(pane, undo),
    redo: (pane: Editor) => run(pane, redo),
    toJSON: () => model.doc.toJSON() as object,
    failures,
    holds: () => holds,
  };
}

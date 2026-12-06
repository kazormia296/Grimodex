// @vitest-environment happy-dom
// 場面の共有本体（`createSharedDocument`）：2 つの画面に任意の順で操作しても、同じ操作を
// 1 画面の editor に行った時と毎手一致する。画面の開け閉めと、元に戻す記録の引き継ぎを含む。
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { getEditorExtensions } from "@/features/editor/extensions";
import { createAiEditedPlugin } from "@/features/attribution/AiEditedPlugin";
import {
  META_ORIGIN,
  createTrashBinCapturePlugin,
} from "@/features/editor/TrashBinCapturePlugin";
import { useTrashBinStore } from "@/features/trash-bin/trashBinStore";
import { useProjectStore } from "@/features/project/projectStore";
import { createSharedDocument } from "./sharedDocument";
import { sharedDocumentDeps } from "./sharedDocumentDeps";

const editors: Editor[] = [];

function create(content: unknown): Editor {
  const editor = new Editor({
    extensions: getEditorExtensions(),
    content: content as object,
  });
  editor.registerPlugin(createAiEditedPlugin());
  editors.push(editor);
  return editor;
}

function clear() {
  for (const editor of editors.splice(0)) editor.destroy();
}

afterEach(() => {
  vi.useRealTimers();
  clear();
});

const para = (text: string, marks?: unknown[]) => ({
  type: "paragraph",
  content: text ? [{ type: "text", text, ...(marks && { marks }) }] : [],
});
const doc = (...content: unknown[]) => ({ type: "doc", content });
const json = (editor: Editor) => JSON.stringify(editor.getJSON());
const text = (editor: Editor) => editor.state.doc.textContent;

/** 再現できる乱数（mulberry32）。 */
function random(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) % limit) | 0;
  };
}

type Rand = ReturnType<typeof random>;

const CHARS = ["あ", "い", "。", "「", "」", "a", " ", "《", "》", "｜", "-"];

function randomSelection(editor: Editor, rand: Rand) {
  const size = editor.state.doc.content.size;
  const from = rand(size);
  const to = rand(3) === 0 ? Math.min(size, from + rand(8)) : from;
  editor.commands.setTextSelection({ from, to });
}

const OPERATIONS: Array<[string, (editor: Editor, rand: Rand) => void]> = [
  [
    "insert",
    (e, r) => {
      const value = Array.from(
        { length: 1 + r(3) },
        () => CHARS[r(CHARS.length)],
      ).join("");
      e.view.dispatch(e.state.tr.insertText(value));
    },
  ],
  ["delete", (e) => void e.commands.deleteSelection()],
  [
    "backspace",
    (e) => {
      const { from } = e.state.selection;
      if (from > 1) e.view.dispatch(e.state.tr.delete(from - 1, from));
    },
  ],
  ["split", (e) => void e.commands.splitBlock()],
  ["join", (e) => void e.commands.joinBackward()],
  ["hardBreak", (e) => void e.commands.setHardBreak()],
  ["bold", (e) => void e.commands.toggleBold()],
  ["heading", (e) => void e.commands.toggleHeading({ level: 2 })],
  ["quote", (e) => void e.commands.toggleBlockquote()],
  ["bullet", (e) => void e.commands.toggleBulletList()],
  [
    "ai",
    (e) =>
      void e
        .chain()
        .command(({ tr }) => {
          tr.setMeta("programmaticInsert", true);
          return true;
        })
        .insertContent({
          type: "text",
          text: "AIの文",
          marks: [{ type: "authorship", attrs: { source: "ai" } }],
        })
        .run(),
  ],
  ["sceneBreak", (e) => void e.commands.insertContent({ type: "sceneBreak" })],
  ["undo", (e) => void e.commands.undo()],
  ["redo", (e) => void e.commands.redo()],
];

const withBlock = [
  {
    type: "sceneBeat",
    attrs: { id: "b1" },
    content: [{ type: "text", text: "beat" }],
  },
  {
    type: "generatedProseBlock",
    attrs: { beatId: "b1" },
    content: [para("生成した文。")],
  },
];
const EDITS: typeof OPERATIONS = [
  ...OPERATIONS.filter(([name]) => name !== "undo" && name !== "redo"),
  // 記録に積まない変更（反映の取り消し、改名の写しなど）。
  [
    "noHistory",
    (e) =>
      e.view.dispatch(
        e.state.tr.insertText("外").setMeta("addToHistory", false),
      ),
  ],
  // 日本語変換の印がついた変更（同じ番号は 1 つの記録にまとまる）。
  [
    "composition",
    (e, r) =>
      e.view.dispatch(e.state.tr.insertText("変").setMeta("composition", r(3))),
  ],
];
const CHOICES: string[] = [
  ...EDITS.map(([name]) => name),
  "closeHistory",
  ...Array(5).fill("undo"),
  ...Array(3).fill("redo"),
];

function two(content: unknown) {
  const a = create(content);
  const b = create(a.getJSON());
  const shared = createSharedDocument(a, sharedDocumentDeps);
  shared.attach(a);
  shared.attach(b);
  return { a, b, shared };
}

describe("場面の共有本体：1 画面の editor と毎手一致する", () => {
  it(
    "300 通り × 80 手（画面の開け閉め・時間の経過を含む）",
    { timeout: 120_000 },
    () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const failures: string[] = [];
      const counts = { undo: 0, redo: 0, opened: 0, closed: 0 };
      let caretMismatch = 0;
      const selection = (e: Editor) =>
        JSON.stringify(e.state.selection.toJSON());
      for (let seed = 1; seed <= 300; seed++) {
        vi.setSystemTime(1_000_000);
        let now = 1_000_000;
        const rand = random(seed);
        const content = doc(
          ...(seed % 2 === 0 ? withBlock : []),
          para("はじめの段落。"),
          para("次の段落「会話」。"),
        );
        const reference = create(content);
        const first = create(reference.getJSON());
        const shared = createSharedDocument(first, sharedDocumentDeps);
        shared.attach(first);
        const panes = [first];
        for (let step = 0; step < 80; step++) {
          now += rand(4) === 0 ? 1000 : 10;
          vi.setSystemTime(now);
          if (rand(12) === 0) {
            if (panes.length === 1) {
              const pane = create(shared.toJSON());
              shared.attach(pane);
              panes.push(pane);
              counts.opened++;
            } else {
              const [pane] = panes.splice(rand(2), 1);
              shared.detach(pane!);
              counts.closed++;
            }
          }
          const pane = panes[rand(panes.length)]!;
          const name = CHOICES[rand(CHOICES.length)]!;
          const sub = 1 + rand(1_000_000);
          const apply = (editor: Editor, isReference: boolean) => {
            const r = random(sub);
            try {
              if (name === "undo" || name === "redo") {
                // どの位置に caret を置いて戻しても、同じ場所へ戻ること。
                randomSelection(editor, r);
                if (isReference) editor.commands[name]();
                else if (shared[name](editor)) {
                  counts[name]++;
                  if (selection(editor) !== selection(reference))
                    caretMismatch++;
                }
                return;
              }
              randomSelection(editor, r);
              if (name === "closeHistory") {
                editor.view.dispatch(closeHistory(editor.state.tr));
                return;
              }
              EDITS.find(([n]) => n === name)![1](editor, r);
            } catch {
              // コマンド自体の失敗は、基準の editor でも同じく起きる。
            }
          };
          apply(reference, true);
          apply(pane, false);
          const expected = json(reference);
          const wrong = panes.findIndex((p) => json(p) !== expected);
          if (wrong >= 0 || shared.failures.length > 0) {
            failures.push(
              `seed=${seed} step=${step} op=${name} pane=${wrong} ${shared.failures[0] ?? ""}`,
            );
            break;
          }
        }
        clear();
      }
      console.log(
        `sharedDocument failures=${failures.length}/300 caretMismatch=${caretMismatch} ${JSON.stringify(counts)} ${failures.slice(0, 6).join(" | ")}`,
      );
      expect(failures).toEqual([]);
      expect(caretMismatch).toBe(0);
    },
  );

  it("本体を作る前の打鍵を、後から開いた画面で戻せる（記録の引き継ぎ）", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const reference = create(doc(para("はじめ。"), para("次。")));
    const a = create(reference.getJSON());
    const type = (editor: Editor, value: string, pos: number) =>
      editor.view.dispatch(editor.state.tr.insertText(value, pos));
    for (const editor of [reference, a]) type(editor, "AAA", 1);
    vi.setSystemTime(1_002_000);
    for (const editor of [reference, a]) type(editor, "BBB", 5);
    reference.commands.undo();
    a.commands.undo();

    const shared = createSharedDocument(a, sharedDocumentDeps);
    shared.attach(a);
    const b = create(shared.toJSON());
    shared.attach(b);
    vi.setSystemTime(1_004_000);
    expect(shared.redo(b)).toBe(true);
    reference.commands.redo();
    expect([json(a), json(b)]).toEqual([json(reference), json(reference)]);
    for (let i = 0; i < 2; i++) {
      expect(shared.undo(b)).toBe(true);
      reference.commands.undo();
      expect([json(a), json(b)]).toEqual([json(reference), json(reference)]);
    }
    expect(text(b)).toBe("はじめ。次。");
    expect(shared.failures).toEqual([]);
  });

  it("後から開いた画面でも、開く前の変更を戻せる", () => {
    const a = create(doc(para("")));
    const shared = createSharedDocument(a, sharedDocumentDeps);
    shared.attach(a);
    a.view.dispatch(a.state.tr.insertText("AAA", 1));
    const b = create(shared.toJSON());
    shared.attach(b);
    expect(shared.undo(b)).toBe(true);
    expect([text(a), text(b)]).toEqual(["", ""]);
    expect(shared.redo(a)).toBe(true);
    expect([text(a), text(b)]).toEqual(["AAA", "AAA"]);
  });

  it("打った画面を閉じた後も、残った画面で戻せる", () => {
    const { a, b, shared } = two(doc(para("")));
    a.view.dispatch(a.state.tr.insertText("AAA", 1));
    shared.detach(a);
    expect(shared.undo(b)).toBe(true);
    expect(text(b)).toBe("");
  });

  it("左で打って右で打つと、右の元に戻すで新しい順に両方戻る", () => {
    const { a, b, shared } = two(doc(para("前。"), para("後。")));
    a.view.dispatch(a.state.tr.insertText("[A]", 1));
    b.view.dispatch(b.state.tr.insertText("[B]", b.state.doc.content.size - 1));
    shared.undo(b);
    expect([text(a), text(b)]).toEqual(["[A]前。後。", "[A]前。後。"]);
    shared.undo(b);
    expect([text(a), text(b)]).toEqual(["前。後。", "前。後。"]);
  });

  it.each([0, 1])(
    "消した直後にどちらの画面で戻しても、ごみ箱に残らない（画面 %i で戻す）",
    (side) => {
      vi.useFakeTimers();
      useProjectStore.setState({ currentProjectId: null });
      useTrashBinStore.setState({
        activeProjectId: "default-project",
        items: new Map(),
        pendingQueue: [],
        isCapturing: true,
      });
      const { a, b, shared } = two(doc(para("これは消す文章です")));
      for (const editor of [a, b]) {
        editor.registerPlugin(createTrashBinCapturePlugin());
        editor.view.dispatch(
          editor.state.tr
            .setMeta(META_ORIGIN, { kind: "scene", id: "scene-1" })
            .setMeta("addToHistory", false),
        );
      }
      a.view.dispatch(a.state.tr.delete(1, 5));
      vi.advanceTimersByTime(600);
      expect(useTrashBinStore.getState().pendingQueue).toHaveLength(1);
      shared.undo(side === 0 ? a : b);
      vi.advanceTimersByTime(600);
      expect(text(a)).toBe("これは消す文章です");
      expect(useTrashBinStore.getState().pendingQueue).toHaveLength(0);
      expect(shared.failures).toEqual([]);
    },
  );
});

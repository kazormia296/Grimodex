// 場面の共有本体：日本語の変換中に、反対側から書き込まれても文が壊れない。実 Chromium の CDP
// （`Input.imeSetComposition`）で変換を起こす。**実 IME ではない**（実 IME は実アプリで確かめる）。
import { afterEach, describe, expect, it } from "vitest";
import { cdp } from "vitest/browser";
import { Editor } from "@tiptap/core";
import { getEditorExtensions } from "@/features/editor/extensions";
import { createAiEditedPlugin } from "@/features/attribution/AiEditedPlugin";
import { createSharedDocument } from "./sharedDocument";
import { sharedDocumentDeps } from "./sharedDocumentDeps";

const editors: Editor[] = [];
const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));

function create(): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: getEditorExtensions(),
    content: "<p>前の段落。</p><p>次の段落。</p>",
  });
  editor.registerPlugin(createAiEditedPlugin());
  editors.push(editor);
  return editor;
}

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.innerHTML = "";
});

type Send = (method: string, params: object) => Promise<unknown>;
const compose = (text: string) =>
  (cdp() as unknown as { send: Send }).send("Input.imeSetComposition", {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  });
const commit = (text: string) =>
  (cdp() as unknown as { send: Send }).send("Input.insertText", { text });

const lines = (e: Editor) =>
  e.state.doc.content.content.map((n) => n.textContent);

/** A の 1 段落目の「前の」の後ろで変換し、途中で B が書く。 */
const CURSOR = 3;
const PEER: Array<[string, (b: Editor) => void, string[]]> = [
  ["何も書かない", () => {}, ["前の日本段落。", "次の段落。"]],
  [
    "同じ段落の先頭",
    (b) => b.view.dispatch(b.state.tr.insertText("[B]", 1)),
    ["[B]前の日本段落。", "次の段落。"],
  ],
  [
    "同じ段落の末尾",
    (b) =>
      b.view.dispatch(
        b.state.tr.insertText("[B]", b.state.doc.child(0).nodeSize - 1),
      ),
    ["前の日本段落。[B]", "次の段落。"],
  ],
  [
    "別の段落",
    (b) =>
      b.view.dispatch(
        b.state.tr.insertText("[B]", b.state.doc.content.size - 1),
      ),
    ["前の日本段落。", "次の段落。[B]"],
  ],
  [
    "変換中の位置ちょうど",
    (b) => b.view.dispatch(b.state.tr.insertText("[B]", CURSOR)),
    [],
  ],
  [
    "同じ位置への AI の流し込み",
    (b) =>
      b.view.dispatch(
        b.state.tr
          .replaceWith(
            CURSOR,
            CURSOR,
            b.schema.text("[AI]", [
              b.schema.marks.authorship!.create({ source: "ai" }),
            ]),
          )
          .setMeta("programmaticInsert", true),
      ),
    [],
  ],
  [
    "変換中の文の直後",
    (b) => b.view.dispatch(b.state.tr.insertText("[B]", CURSOR + 2)),
    ["前の日本[B]段落。", "次の段落。"],
  ],
  [
    "変換中の文の途中",
    (b) => b.view.dispatch(b.state.tr.insertText("[B]", CURSOR + 1)),
    [],
  ],
  [
    "前に段落を足す",
    (b) =>
      b.view.dispatch(
        b.state.tr.insert(
          0,
          b.schema.nodes.paragraph!.create(null, b.schema.text("[新]")),
        ),
      ),
    ["[新]", "前の日本段落。", "次の段落。"],
  ],
];

/**
 * single は分割していない 1 つの editor（基準）、hold は共有本体＋変換中の画面への写しを溜める形。
 */
function wire(kind: "single" | "hold") {
  const a = create();
  if (kind === "single") {
    return { a, b: a, undo: () => a.commands.undo(), failures: [] as string[] };
  }
  const b = create();
  const doc = createSharedDocument(a, sharedDocumentDeps, {
    holdWhileComposing: true,
  });
  doc.attach(a);
  doc.attach(b);
  return { a, b, undo: () => doc.undo(a), failures: doc.failures };
}

async function composeNihon(a: Editor, during: () => void) {
  a.commands.focus();
  a.commands.setTextSelection(CURSOR);
  await frame();
  await compose("に");
  await frame();
  expect(a.view.composing).toBe(true);
  await compose("にほ");
  await frame();
  during();
  await frame();
  const composingAfterPeer = a.view.composing;
  await compose("にほん");
  await frame();
  await compose("日本");
  await frame();
  await commit("日本");
  await frame();
  await new Promise((r) => setTimeout(r, 500));
  return composingAfterPeer;
}

describe("変換中に別の書込みを受ける", () => {
  it.each(PEER)("%s", async (name, write, expected) => {
    const { a, b, failures } = wire("hold");
    const composingAfterPeer = await composeNihon(a, () => write(b));

    console.log(
      `${name}: composingAfterPeer=${composingAfterPeer} A=${JSON.stringify(lines(a))}`,
    );
    expect(failures).toEqual([]);
    expect(lines(b)).toEqual(lines(a));
    if (expected.length > 0) {
      expect(lines(a)).toEqual(expected);
    } else {
      // 位置ちょうどは前後どちらでもよい。両方の文が 1 回ずつ残ること。
      const joined = lines(a).join("/");
      expect(joined).toMatch(/日本/);
      expect(joined.match(/にほ|ｎ/g)).toBeNull();
      expect(joined.match(/\[(B|AI)\]/g)).toHaveLength(1);
      expect(joined.replace(/日本|\[(B|AI)\]/g, "")).toBe(
        "前の段落。/次の段落。",
      );
    }
  });
});

describe("変換して確定した後の元に戻す", () => {
  const far = (b: Editor) =>
    b.view.dispatch(b.state.tr.insertText("[B]", b.state.doc.content.size - 1));
  const CASES: Array<[string, { pause: number; peer: boolean }]> = [
    ["直前の打鍵と間を空ける", { pause: 700, peer: false }],
    ["直前の打鍵と続ける", { pause: 0, peer: false }],
    ["変換中に離れた場所へ書込みが入る", { pause: 700, peer: true }],
  ];

  it.each(CASES)("%s", async (name, { pause, peer }) => {
    const run = async (kind: "single" | "hold") => {
      const { a, b, undo, failures } = wire(kind);
      a.view.dispatch(a.state.tr.insertText("ab", 3));
      await new Promise((r) => setTimeout(r, pause));
      await composeNihon(a, () => {
        if (peer) far(b);
      });
      const states = [lines(a)];
      for (let i = 0; i < 4; i++) {
        undo();
        await frame();
        states.push(lines(a));
        expect(lines(b)).toEqual(lines(a));
      }
      expect(failures).toEqual([]);
      for (const editor of editors.splice(0)) editor.destroy();
      document.body.innerHTML = "";
      return states;
    };
    const single = await run("single");
    console.log(`${name}: single=${JSON.stringify(single)}`);
    // 元に戻すが実際に効いていて、最後は元の文書に戻ること（空振りの一致を防ぐ）。
    expect(single[0]!.join("/")).toContain("日本");
    expect(single[1]).not.toEqual(single[0]);
    expect(single.at(-1)).toEqual(["前の段落。", "次の段落。"]);
    expect(await run("hold")).toEqual(single);
  });
});

describe("溜めた書込みがある時の元に戻す（hold）", () => {
  it.each(PEER.slice(1))("%s", async (name, write) => {
    const { a, b, undo, failures } = wire("hold");
    await composeNihon(a, () => write(b));
    const states = [lines(a)];
    for (let i = 0; i < 4; i++) {
      undo();
      await frame();
      states.push(lines(a));
      expect(lines(b)).toEqual(lines(a));
    }
    console.log(`undo ${name}: ${JSON.stringify(states)}`);
    expect(failures).toEqual([]);
    // 流し込みは記録に積むかどうかが書き手しだい。ここの書込みは積むので全部戻る。
    expect(states.at(-1)).toEqual(["前の段落。", "次の段落。"]);
  });
});

describe("変換の途中に何度も流し込まれる（hold）", () => {
  // 反対側のビート生成を真似て、変換の各段の間に少しずつ書き足す。
  const PLACES: Array<[string, number, string]> = [
    ["変換中の文の直後から", 0, "前の日本[1][2][3]段落。/次の段落。"],
    ["離れた段落の末尾へ", -1, "前の日本段落。/次の段落。[1][2][3]"],
  ];

  it.each(PLACES)("%s", async (_name, at, expected) => {
    const { a, b, undo, failures } = wire("hold");
    // 離れた段落なら末尾、そうでなければ B に写っている「段」の直前（変換中の文と、
    // 先に流し込んだ分の後ろ）に書き足す。
    const chunk = (text: string) => {
      const from =
        at < 0
          ? b.state.doc.content.size - 1
          : 1 + b.state.doc.child(0).textContent.indexOf("段");
      b.view.dispatch(
        b.state.tr.insertText(text, from).setMeta("programmaticInsert", true),
      );
    };
    a.commands.focus();
    a.commands.setTextSelection(CURSOR);
    await frame();
    await compose("に");
    await frame();
    await compose("にほ");
    await frame();
    chunk("[1]");
    await frame();
    await compose("にほん");
    await frame();
    chunk("[2]");
    await frame();
    await compose("日本");
    await frame();
    chunk("[3]");
    await frame();
    expect(a.view.composing).toBe(true);
    expect(lines(a).join("/")).not.toMatch(/\[/);
    await commit("日本");
    await frame();
    await new Promise((r) => setTimeout(r, 500));

    expect(failures).toEqual([]);
    expect(lines(a).join("/")).toBe(expected);
    expect(lines(b)).toEqual(lines(a));
    for (let i = 0; i < 6; i++) {
      undo();
      await frame();
      expect(lines(b)).toEqual(lines(a));
    }
    expect(lines(a).join("/")).toBe("前の段落。/次の段落。");
  });
});

describe("確定してすぐ次の変換（hold）", () => {
  // 実際の日本語入力は、確定と次の変換の間が短い。間隔を変えて、その間と変換中に
  // 反対側から流し込む。両側（段落の先頭と変換中の文の直後）への書込みも混ぜる。
  it.each([0, 20, 100, 600])("間隔 %i ms", async (gap) => {
    const { a, b, undo, failures } = wire("hold");
    const after = (text: string) =>
      b.view.dispatch(
        b.state.tr
          .insertText(text, 1 + b.state.doc.child(0).textContent.indexOf("段"))
          .setMeta("programmaticInsert", true),
      );
    const head = (text: string) =>
      b.view.dispatch(
        b.state.tr.insertText(text, 1).setMeta("programmaticInsert", true),
      );
    const wait = () => new Promise((r) => setTimeout(r, gap));
    a.commands.focus();
    a.commands.setTextSelection(CURSOR);
    await frame();
    await compose("に");
    await compose("にほ");
    await frame();
    after("[1]");
    head("[h1]");
    await frame();
    await compose("日本");
    await commit("日本");
    after("[2]");
    await wait();
    await compose("ご");
    await frame();
    head("[h2]");
    after("[3]");
    await frame();
    await compose("語");
    await commit("語");
    await new Promise((r) => setTimeout(r, 600));

    console.log(`gap=${gap} A=${JSON.stringify(lines(a))}`);
    expect(failures).toEqual([]);
    expect(lines(b)).toEqual(lines(a));
    const joined = lines(a).join("/");
    // 変換した 2 語が 1 回ずつ、確定前の仮名は残らず、流し込みは全部 1 回ずつ。
    // 静止の待ち（300ms）より短い間隔なら 2 語は続く。超えると追いついた時に、caret の
    // 位置に入った流し込みの後ろへ caret が動く（1 つの editor への書込みと同じ）。
    expect(joined.match(/日本/g)).toHaveLength(1);
    expect(joined.match(/語/g)).toHaveLength(1);
    if (gap < 300) expect(joined.match(/日本語/g)).toHaveLength(1);
    expect(joined).not.toMatch(/[にほご]/);
    for (const token of ["[1]", "[2]", "[3]", "[h1]", "[h2]"]) {
      expect(joined.split(token)).toHaveLength(2);
    }
    expect(joined.replace(/日本|語|\[h?\d\]/g, "")).toBe(
      "前の段落。/次の段落。",
    );
    for (let i = 0; i < 12; i++) {
      undo();
      await frame();
      expect(lines(b)).toEqual(lines(a));
    }
    expect(lines(a).join("/")).toBe("前の段落。/次の段落。");
  });

  it("静止を待つ前に、溜めている画面から元に戻す", async () => {
    const { a, b, undo, failures } = wire("hold");
    await composeNihon(a, () => {});
    a.commands.setTextSelection(CURSOR);
    await frame();
    await compose("ご");
    await frame();
    b.view.dispatch(b.state.tr.insertText("[B]", 1));
    await frame();
    await commit("語");
    await frame();
    undo();
    await frame();
    expect(failures).toEqual([]);
    expect(lines(b)).toEqual(lines(a));
    expect(lines(a).join("/")).not.toMatch(/\[B\]/);
  });
});

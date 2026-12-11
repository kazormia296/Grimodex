// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { expect, it } from "vitest";
import cases from "../../../src-tauri/crates/grimodex-core/tests/fixtures/snippet_html_projection.json";
import {
  getDetailEditorExtensions,
  readDetailContent,
} from "./detailEditorExtensions";
import { BEAT_STREAM_META } from "./GeneratedProseBlockNode";
import { getEditorExtensions } from "./extensions";
import { centralSchema, readStoredBody } from "./document/readStoredBody";
import { serializeSnippet } from "./document/saveEditorDocument";

const positive = [
  "decorated",
  "code",
  "adjacent-safe",
  "atoms",
  "attribute-types",
  "generated-modified",
] as const;
const trailing = [
  "terminal-code",
  "terminal-break",
  "terminal-quote",
  "terminal-generated",
] as const;
const autolink = ["autolink", "autolink-domain"] as const;
const held = [
  "orphan",
  "orphan-modified",
  "generated-unmodified",
  ...trailing,
  ...autolink,
  "terminal-lf",
  "adjacent-lf",
  "existing-lf",
  "whitespace-only",
  "terminal-cr",
  "between-cr-lf",
  "ruby",
  "beat",
  "broken-tail",
] as const;

it("共有する候補・保留の取りこぼしがない", () => {
  expect(Object.keys(cases).sort()).toEqual(
    [...positive, ...held, "after-edit"].sort(),
  );
  for (const id of held) {
    expect(cases[id].candidate).toBeNull();
    expect(cases[id].outcomes).toEqual(
      cases[id].rows.map(() => "DocumentHeld"),
    );
  }
});

function detail(raw: string) {
  const read = readDetailContent(raw);
  if (!read.readable) throw new Error("unreadable");
  const editor = new Editor({
    extensions: getDetailEditorExtensions(),
    content: read.content,
  });
  // 詳細欄の mount 後の再適用（useDetailContentGuard.apply）。
  editor
    .chain()
    .setMeta(BEAT_STREAM_META, true)
    .setContent(read.content, { emitUpdate: false })
    .run();
  return editor;
}

const central = (raw: string) =>
  centralSchema().nodeFromJSON(readStoredBody(raw));

type Surface = "中央" | "詳細";
function save(raw: string, surface: Surface) {
  const editor =
    surface === "詳細"
      ? detail(raw)
      : new Editor({ extensions: getEditorExtensions() });
  try {
    if (surface === "中央") {
      editor.commands.setContent(readStoredBody(raw), {
        emitUpdate: false,
        errorOnInvalidContent: true,
      });
    }
    const doc = editor.state.doc;
    doc.check();
    return {
      doc,
      html: surface === "中央" ? serializeSnippet(doc) : editor.getHTML(),
    };
  } finally {
    editor.destroy();
  }
}

type Case = (typeof cases)[(typeof positive)[number]];
// 隣接する同じ印の分割だけは無視。両隣・装飾・atom の属性と位置も全て比較する。
function snapshot(doc: Node, projection?: Case) {
  const items: unknown[] = [];
  let legacy = 0;
  doc.descendants((node, pm) => {
    const marks = node.marks.map((m) => m.toJSON());
    if (!node.isText) {
      items.push([pm, node.type.name, node.attrs, marks]);
      return;
    }
    for (const char of node.text!) {
      const row = projection?.rows.find(
        (r, i) =>
          r.from <= legacy &&
          legacy < r.to &&
          ["New", "FillUnmarked"].includes(projection.outcomes[i]),
      );
      const expected = [...marks];
      if (row && !node.marks.some((m) => m.type.name === "authorship")) {
        const { from: _from, to: _to, ...attrs } = row;
        expected.push({
          type: "authorship",
          attrs: {
            timestamp: null,
            model: null,
            traceId: null,
            chatMessageId: null,
            manualOverride: false,
            originalLength: null,
            toolName: null,
            toolVersion: null,
            ...attrs,
          },
        });
      }
      items.push([
        pm,
        char,
        expected.sort((a, b) => a.type.localeCompare(b.type)),
      ]);
      legacy += char.length;
      pm += char.length;
    }
  });
  return items;
}

it.each(positive)("%s: 原文・同じ候補を両方向で二度保存する", (id) => {
  const c = cases[id];
  const original = central(c.html);
  if (id === "decorated") {
    const existing = original.firstChild!.child(2);
    expect(existing.text).toBe("B");
    expect(existing.marks[0].attrs).toEqual({
      source: "human",
      timestamp: null,
      model: null,
      chatMessageId: null,
      traceId: null,
      manualOverride: true,
      originalLength: 2,
      toolName: "pen",
      toolVersion: "v1",
    });
  }
  if (id === "adjacent-safe")
    expect(central(c.candidate).firstChild!.child(1).text).toBe("A  B");
  for (const [raw, expected] of [
    [c.html, snapshot(original)],
    [c.candidate, snapshot(original, c)],
  ] as const) {
    expect(snapshot(central(raw))).toEqual(expected);
    for (const first of ["中央", "詳細"] as const) {
      const a = save(raw, first);
      for (const doc of [a.doc, central(a.html)])
        expect(snapshot(doc)).toEqual(expected);
      for (const second of ["中央", "詳細"] as const) {
        const b = save(a.html, second);
        expect(snapshot(b.doc)).toEqual(expected);
        expect(snapshot(central(b.html))).toEqual(expected);
        expect(b.html).toBe(a.html);
      }
      const dom = new DOMParser().parseFromString(a.html, "text/html");
      for (const span of dom.querySelectorAll("span[data-authorship]")) {
        expect(span.getAttribute("source")).toBe(
          span.getAttribute("data-authorship"),
        );
      }
    }
  }
});

it.each([
  ["orphan", 0],
  ["orphan-modified", 1],
] as const)("%s: 詳細欄で生成ブロックだけが外れる", (id, index) => {
  const raw = cases[id].html;
  const original = central(raw);
  const block = original.child(index);
  expect(block.attrs.beatId).toBe("b");
  const { html } = save(raw, "詳細");
  expect(html).not.toContain("data-beat-id");
  const saved = central(html);
  expect(saved.textContent).toBe(original.textContent);
  expect(saved.child(index).eq(block.firstChild!)).toBe(true);
  expect(saved.child(index).firstChild!.marks[0].attrs.source).toBe("human");
});

it("中央への読込は ID のない生成ブロックの modified も変える", () => {
  const raw = cases["generated-unmodified"].html;
  expect(central(raw).firstChild!.firstChild!.attrs.modified).toBe(false);
  const saved = central(save(raw, "中央").html);
  expect(saved.firstChild!.firstChild!.attrs.modified).toBe(true);
});

it.each(trailing)("%s: 両保存口で最上位の末尾に空段落が増える", (id) => {
  const raw = cases[id].html;
  const before = central(raw).toJSON().content;
  for (const surface of ["中央", "詳細"] as const) {
    const saved = central(save(raw, surface).html);
    expect(saved.toJSON().content.slice(0, -1)).toEqual(before);
    expect(saved.lastChild!.type.name).toBe("paragraph");
    expect(saved.lastChild!.content.size).toBe(0);
  }
});

it.each(autolink)("%s: 中央への読込で URL の表示文字に link が加わる", (id) => {
  const raw = cases[id].html;
  expect(central(raw).firstChild!.firstChild!.marks).toEqual([]);
  const saved = central(save(raw, "中央").html);
  expect(saved.firstChild!.firstChild!.marks[0]?.type.name).toBe("link");
});

// 保留した位置に仮に印を置くとどうなるか。成功候補の組み立てには使わない。
const ai = (text: string) =>
  `<span data-authorship="ai" source="ai">${text}</span>`;
it.each([
  ["terminal-lf", "A\n", `${ai("A")}\n`, "A", "A"],
  ["adjacent-lf", "A\n  B", `A${ai("\n ")}${ai(" ")}B`, "A\n  B", "AB"],
  ["existing-lf", "A\n  B", `A${ai("\n ")}${ai(" ")}B`, "A\n  B", "AB"],
  ["whitespace-only", "", `${ai("\n ")} `, "\n  ", "\n  "],
  ["terminal-cr", "A\n", `A${ai("&#13;")}`, "A\n", "A"],
  ["between-cr-lf", "A\nB", `${ai("A&#13;")}&#10;B`, "A\n\nB", "A\n\nB"],
] as const)(
  "%s: 対応が変わる段階を実 reader で区別する",
  (id, original, probe, first, second) => {
    expect(central(cases[id].html).textContent).toBe(original);
    const a = save(`<pre><code>${probe}</code></pre>`, "詳細");
    expect(a.doc.textContent).toBe(first);
    expect(save(a.html, "中央").doc.textContent).toBe(second);
  },
);

it("復号時の型変換と次の読込時の属性改行の変換を区別する", () => {
  const raw = `<p><span data-authorship="ai" source="ai" model="x&#13;y" traceid="x&#13;&#10;y" chatmessageid="00042" timestamp="false">A</span><span data-authorship="ai" source="ai" traceid="9007199254740993" model="true">B</span></p>`;
  const a = save(raw, "中央");
  const b = save(a.html, "詳細");
  for (const [doc, model, traceId] of [
    [a.doc, "x\ry", "x\r\ny"],
    [b.doc, "x\ny", "x\ny"],
  ] as const) {
    expect(doc.firstChild!.child(0).marks[0].attrs).toMatchObject({
      model,
      traceId,
      chatMessageId: 42,
      timestamp: false,
    });
    expect(doc.firstChild!.child(1).marks[0].attrs).toMatchObject({
      model: true,
      traceId: 9007199254740992,
    });
  }
});

it("インライン code 内の出典は落ち、ruby やビートの表示は通常の text ではない", () => {
  const inline = central(`<p><code>${ai("X")}</code></p>`).firstChild!
    .firstChild!;
  expect(inline.marks.map((m) => m.type.name)).toEqual(["code"]);
  expect(central(cases.ruby.html).firstChild!.child(1).type.name).toBe("ruby");
  expect(central(cases.beat.html).child(1).type.name).toBe("sceneBeat");
});

it("人が5字足した保存値そのものを Rust の旧行ゼロのケースに渡す", () => {
  const editor = detail(cases["attribute-types"].candidate);
  try {
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, "12345");
    const html = editor.getHTML();
    expect(html).toBe(cases["after-edit"].html);
    expect(save(html, "中央").html).toBe(html);
    expect(central(html).firstChild!.lastChild!.marks).toEqual([]);
  } finally {
    editor.destroy();
  }
});

// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { expect, it } from "vitest";
import cases from "../../../src-tauri/crates/grimodex-core/tests/fixtures/snippet_html_projection.json";
import {
  getDetailEditorExtensions,
  readDetailContent,
} from "./detailEditorExtensions";
import { centralSchema, readStoredBody } from "./document/readStoredBody";
import { serializeSnippet } from "./document/saveEditorDocument";

const positive = [
  "decorated",
  "code",
  "adjacent-safe",
  "atoms",
  "attribute-types",
] as const;
const held = [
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
  return new Editor({
    extensions: getDetailEditorExtensions(),
    content: read.content,
  });
}

const central = (raw: string) =>
  centralSchema().nodeFromJSON(readStoredBody(raw));

type Surface = "中央" | "詳細";
function save(raw: string, surface: Surface) {
  if (surface === "中央") {
    const doc = central(raw);
    doc.check();
    return { doc, html: serializeSnippet(doc) };
  }
  const editor = detail(raw);
  try {
    const doc = editor.state.doc;
    doc.check();
    return { doc, html: editor.getHTML() };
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
    for (const first of ["中央", "詳細"] as const) {
      const a = save(raw, first);
      const b = save(a.html, first === "中央" ? "詳細" : "中央");
      for (const doc of [a.doc, b.doc, central(b.html)])
        expect(snapshot(doc)).toEqual(expected);
      expect(b.html).toBe(a.html);
      const dom = new DOMParser().parseFromString(b.html, "text/html");
      for (const span of dom.querySelectorAll("span[data-authorship]")) {
        expect(span.getAttribute("source")).toBe(
          span.getAttribute("data-authorship"),
        );
      }
    }
  }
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
    expect(serializeSnippet(central(html))).toBe(html);
    expect(central(html).firstChild!.lastChild!.marks).toEqual([]);
  } finally {
    editor.destroy();
  }
});

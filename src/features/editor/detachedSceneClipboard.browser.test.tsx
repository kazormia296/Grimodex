import { Editor, type JSONContent } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { getFileBackedEditorExtensions } from "@/features/external-mount/fileBackedEditorExtensions";
import { markdownToPmJson } from "@/features/external-mount/markdownBridge";
import { createUnplacedBeatExtensions } from "./beat/createUnplacedBeatExtensions";
import { getEditorExtensions } from "./extensions";

const doc = markdownToPmJson(
  "前\n\n- [ ] 原稿\n- [x] 校正\n\n挿絵![図](page.png)\n\n後",
) as JSONContent;
const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) {
    editor.view.dom.remove();
    editor.destroy();
  }
});

function summary(editor: Editor) {
  const found: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === "taskItem")
      found.push(`task:${node.attrs.checked}:${node.textContent}`);
    if (node.type.name === "image")
      found.push(`image:${node.attrs.src}:${node.attrs.alt}`);
  });
  return found;
}

const kept = ["task:false:原稿", "task:true:校正", "image:page.png:図"];

function clipboard(
  editor: Editor,
  type: "cut" | "copy" | "paste",
  clipboardData: DataTransfer,
) {
  editor.view.dom.dispatchEvent(
    new ClipboardEvent(type, {
      clipboardData,
      bubbles: true,
      cancelable: true,
    }),
  );
}

/** 最上位ブロック `from`〜`to`（`to` を含まない）の位置。 */
function blockRange(editor: Editor, from: number, to: number) {
  const { doc: current } = editor.state;
  let start = 0;
  let end = 0;
  for (let i = 0; i < to; i++) {
    if (i < from) start += current.child(i).nodeSize;
    end += current.child(i).nodeSize;
  }
  return { start, end };
}

/** 前の段落の末尾から後の段落の先頭まで（項目と画像の段落を丸ごと含む）。 */
function selectMiddle(editor: Editor) {
  const { start, end } = blockRange(editor, 1, 3);
  editor.commands.setTextSelection({ from: start - 1, to: end + 1 });
}

describe.each([
  ["解除後の場面", () => getEditorExtensions()],
  ["ファイルと結び付いた場面", () => getFileBackedEditorExtensions()],
])("%s の切り取りと移動", (_label, extensions) => {
  function open(content: JSONContent) {
    const element = document.body.appendChild(document.createElement("div"));
    const editor = new Editor({ element, extensions: extensions(), content });
    editors.push(editor);
    return editor;
  }

  it("同じ場面の中で切り取って貼り付ける", () => {
    const editor = open(doc);
    expect(summary(editor)).toEqual(kept);
    const data = new DataTransfer();
    selectMiddle(editor);
    clipboard(editor, "cut", data);
    expect(summary(editor)).toEqual([]);
    editor.commands.focus("end");
    editor.commands.splitBlock();
    clipboard(editor, "paste", data);
    expect(summary(editor)).toEqual(kept);
  });

  it("別の場面へ切り取って貼り付ける", () => {
    const source = open(doc);
    const target = open({ type: "doc", content: [{ type: "paragraph" }] });
    const data = new DataTransfer();
    selectMiddle(source);
    clipboard(source, "cut", data);
    clipboard(target, "paste", data);
    expect(summary(target)).toEqual(kept);
  });

  it("画像の段落を段落ごと移動する", () => {
    const editor = open(doc);
    // ファイルと結び付いた場面には段落の移動がない。
    if (!("moveLineUp" in editor.commands)) return;
    editor.commands.setTextSelection(blockRange(editor, 2, 3).start + 1);
    expect(editor.commands.moveLineUp()).toBe(true);
    expect(editor.state.doc.child(1).textContent).toBe("挿絵");
    expect(summary(editor).sort()).toEqual([...kept].sort());
  });
});

function mount(
  extensions = getEditorExtensions(),
  content: unknown = "<p></p>",
) {
  const element = document.body.appendChild(document.createElement("div"));
  const editor = new Editor({
    element,
    extensions,
    content: content as JSONContent,
  });
  editors.push(editor);
  return editor;
}

function pasteHtml(editor: Editor, html: string) {
  const data = new DataTransfer();
  data.setData("text/html", html);
  data.setData("text/plain", "外");
  clipboard(editor, "paste", data);
}

it("clipboard の印をまねた外の HTML からは画像も項目も増えない", () => {
  const source = mount(getEditorExtensions(), doc);
  const data = new DataTransfer();
  selectMiddle(source);
  clipboard(source, "cut", data);
  const own = data.getData("text/html");
  expect(own).toContain('src="page.png"');
  for (const forged of [
    own.replace('src="page.png"', 'src="https://example.invalid/a.png"'),
    '<p data-pm-slice="0 0 []"><img src="https://example.invalid/a.png"></p>',
    '<ul data-pm-slice="0 0 []" data-type="taskList"><li data-type="taskItem" data-checked="true"><p>外</p></li></ul>',
  ]) {
    const target = mount();
    pasteHtml(target, forged);
    expect(summary(target)).toEqual([]);
    expect(target.view.dom.querySelector("img[src]")).toBeNull();
  }
});

it("OS の clipboard が足す meta と comment があっても自分の切り取りを貼る", () => {
  const source = mount(getEditorExtensions(), doc);
  const data = new DataTransfer();
  selectMiddle(source);
  clipboard(source, "cut", data);
  const target = mount();
  pasteHtml(
    target,
    `<meta charset='utf-8'><html><body><!--StartFragment-->${data.getData("text/html")}<!--EndFragment--></body></html>`,
  );
  expect(summary(target)).toEqual(kept);
});

it("画像と項目のない本文の貼り付けは今の結果のまま", () => {
  const content = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "太", marks: [{ type: "bold" }] },
          { type: "text", text: "字と" },
          {
            type: "text",
            text: "伏線",
            marks: [{ type: "foreshadowSetup", attrs: { setupId: "s" } }],
          },
        ],
      },
      { type: "paragraph", content: [{ type: "text", text: "次の段落" }] },
    ],
  };
  const external =
    '<h2>見出し</h2><ul><li>一</li></ul><p><img src="page.png">外</p>';
  const results = [
    getEditorExtensions(),
    getEditorExtensions().filter((e) => e.name !== "storedNodeClipboard"),
  ].map((extensions) => {
    const source = mount(extensions, content);
    const data = new DataTransfer();
    source.commands.selectAll();
    clipboard(source, "copy", data);
    const target = mount(extensions);
    clipboard(target, "paste", data);
    const outside = mount(extensions);
    pasteHtml(outside, external);
    return [target.getJSON(), outside.getJSON()];
  });
  expect(results[0]).toEqual(results[1]);
  expect(JSON.stringify(results[0])).toContain("次の段落");
});

it("ビートの欄でも画像を表示し、切り取りと貼り付けで残る", () => {
  const image = { type: "image", attrs: { src: "page.png" } };
  const source = mount(
    createUnplacedBeatExtensions(() => {}),
    {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "前" }, image],
        },
      ],
    },
  );
  expect(summary(source)).toEqual(["image:page.png:null"]);
  const data = new DataTransfer();
  source.commands.selectAll();
  clipboard(source, "cut", data);
  clipboard(source, "paste", data);
  expect(summary(source)).toEqual(["image:page.png:null"]);
});

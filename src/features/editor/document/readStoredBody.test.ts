// @vitest-environment happy-dom
/**
 * 断片・年表・Codex の中央の読込みと保存の往復。EditorPane と同じく、loader の本文を
 * 中央の拡張の editor に setContent し、saveEditorDocument の保存値をまた読み込む。
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { Editor, getSchema, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { getEditorExtensions } from "@/features/editor/extensions";
import {
  getDetailEditorExtensions,
  readDetailContent,
} from "@/features/editor/detailEditorExtensions";
import {
  PLAIN_BODIES,
  STRING_BODIES,
  centralSchema,
  expectedShape,
  lineShape,
} from "@/test-utils/detailNotationFixture";
import { showsStoredBody } from "../showsStoredBody";
import { loadEditorDocument } from "./loadEditorDocument";
import {
  isPlainSnippetWithBlockStart,
  isStoredHtml,
  readStoredBody,
} from "./readStoredBody";
import {
  defaultEditorDocumentServices,
  saveEditorDocument,
  serializeSnippet,
  type EditorDocumentServices,
} from "./saveEditorDocument";
import type { EditorDocumentTarget, LoadedEditorDocument } from "./types";

const central = new Editor({ extensions: getEditorExtensions() });
afterAll(() => central.destroy());

type Kind = "snippet" | "chronicle-event" | "codex";
const KINDS: Kind[] = ["snippet", "chronicle-event", "codex"];

function load(kind: Kind, raw: string): Promise<LoadedEditorDocument> {
  const getCurrentProjectId = () => "p";
  const target: EditorDocumentTarget =
    kind === "codex"
      ? { kind, id: "x", phase: { mode: "base" } }
      : { kind, id: "x" };
  return loadEditorDocument(target, {
    codex: {
      phase: { mode: "base" },
      sceneTimeIndex: null,
      resolutionMode: null,
    },
    services: {
      snippet: {
        getSnippet: async () => ({ content: raw, version: 1 }),
        getCurrentProjectId,
      },
      chronicleEvent: {
        getEvent: async () => ({ detail: raw, version: 1 }),
        getCurrentProjectId,
      },
      codex: {
        getCodexEntry: async () => ({ content: raw, version: 1 }),
        loadPhasesForEntry: async () => {},
        getPhasesForEntry: () => [],
        getCurrentProjectId,
      },
    },
  });
}

/** EditorPane の読込みと同じ適用。 */
async function open(kind: Kind, raw: string) {
  const loaded = await load(kind, raw);
  central.commands.setContent(loaded.content, {
    emitUpdate: false,
    ...(kind === "codex" ? { errorOnInvalidContent: true } : {}),
  });
  return { loaded, json: central.getJSON() };
}

/** 中央の保存形式（断片は HTML、年表と Codex は JSON）の値を返す。 */
async function save(loaded: LoadedEditorDocument): Promise<string> {
  let saved: string | undefined;
  const capture = (value: string | undefined) => {
    saved = value;
    return Promise.resolve({ persisted: true, version: 2 });
  };
  const services = {
    ...defaultEditorDocumentServices,
    updateSnippet: vi.fn((_id, data) => capture(data.content)),
    updateCodexText: vi.fn((_id, data) => capture(data.content)),
    updateChronicleEvent: vi.fn((input) => capture(input.detail)),
  } as unknown as EditorDocumentServices;
  await saveEditorDocument(loaded.binding, central.state.doc, services);
  if (saved === undefined) throw new Error("保存されていない");
  return saved;
}

describe.each(KINDS)("中央の %s の読込み", (kind) => {
  it("タグ例は断片だけ平文として読み、表示と保存先を同じ読みで照合する", async () => {
    const raw = "<p> は段落、<br> は改行";
    const { loaded } = await open(kind, raw);
    expect(central.state.doc.textContent).toBe(
      kind === "snippet" ? raw : " は段落、 は改行",
    );
    expect(showsStoredBody(central, raw, loaded.binding.kind)).toBe(true);
  });

  it.each(PLAIN_BODIES)(
    "平文: $name は行ごとの段落で開き、保存して開き直しても同じ",
    async ({ raw, lines }) => {
      const first = await open(kind, raw);
      expect(lineShape(first.json)).toEqual(expectedShape(lines));

      const saved = await save(first.loaded);
      expect(
        kind === "snippet" ? saved.startsWith("<p") : saved[0] === "{",
      ).toBe(true);
      const again = await open(kind, saved);

      expect(lineShape(again.json)).toEqual(expectedShape(lines));
      expect(again.json).toEqual(first.json);
    },
  );

  it.each(["", "{}"])("%j は空の本文", async (raw) => {
    expect((await load(kind, raw)).content).toBe("");
  });

  it("空行入りの code block を含む HTML は、保存して開き直しても割れない", async () => {
    const first = await open(kind, STRING_BODIES[0].raw);
    expect(first.json.content?.map((node) => node.type)).toEqual([
      "paragraph",
      "codeBlock",
      "paragraph",
    ]);
    expect(first.json.content?.[1].content).toEqual([
      { type: "text", text: "一行目\n\n三行目" },
    ]);

    const again = await open(kind, await save(first.loaded));

    expect(again.json).toEqual(first.json);
  });

  it("保存済み HTML の中の記号は Markdown にしない", async () => {
    const { json } = await open(
      kind,
      "<p># 見出し</p><p>[注]: これは注です</p><p>**強調**</p>",
    );

    expect(lineShape(json)).toEqual(
      expectedShape(["# 見出し", "[注]: これは注です", "**強調**"]),
    );
  });
});

describe("保存済み HTML の判定", () => {
  it("schema の最上位に来る node の保存形は、すべて HTML と判定する", () => {
    const schema = centralSchema();
    const top = Object.values(schema.nodes).filter((type) =>
      schema.topNodeType.contentMatch.matchType(type),
    );
    const unclassified = top
      .map((type) => {
        const node = type.createAndFill();
        if (!node) return `${type.name}: 作れない`;
        const html = serializeSnippet(schema.node("doc", null, [node]));
        return isStoredHtml(html) ? null : `${type.name}: ${html}`;
      })
      .filter(Boolean);

    expect(top.length).toBeGreaterThan(5);
    expect(unclassified).toEqual([]);
  });

  it.each(["<p>", "<p >", "<hr/>", "<hr>", "<h6>", '<div class="a">'])(
    "%j で始まる本文は HTML",
    (raw) => {
      expect(isStoredHtml(raw)).toBe(true);
    },
  );

  it.each([
    "<pro>",
    "<h7>",
    "<p",
    "<strong>a</strong>",
    " <p>a</p>",
    "前<p>a</p>",
    "<主人公>",
  ])("%j で始まる本文は平文", (raw) => {
    expect(isStoredHtml(raw)).toBe(false);
  });

  it("保存形の連続する空白とタブは、複数行の code block があっても詰めない", () => {
    expect(
      lineShape(
        readStoredBody(
          "<p>  a  b\tc </p><pre><code>一\n二</code></pre><p>   </p>",
        ) as JSONContent,
      ),
    ).toEqual([["  a  b\tc "], "codeBlock", ["   "]]);
  });

  it("改行を含む段落がある保存形でも、字下げは落ちず、改行は行の区切りになる", () => {
    // 場面への挿入の経路（insertFromSnippet）は断片のタブにも入り、改行ごと 1 つの文字になる。
    const doc = centralSchema().nodeFromJSON({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "  字下げ" }] },
        { type: "paragraph", content: [{ type: "text", text: "一\n二" }] },
      ],
    });

    expect(
      lineShape(readStoredBody(serializeSnippet(doc)) as JSONContent),
    ).toEqual([["  字下げ"], ["一", "(hardBreak)", "二"]]);
  });

  it("tag の間の改行は block を増やさない", () => {
    expect(
      lineShape(
        readStoredBody(
          "<p>前</p>\r\n<pre><code>a\n\nb</code></pre>\n<p>後</p>\n",
        ) as JSONContent,
      ),
    ).toEqual([["前"], "codeBlock", ["後"]]);
    expect(
      (
        readStoredBody(
          "<ul>\n  <li>\n    <p>項目</p>\n  </li>\n</ul>\n",
        ) as JSONContent
      ).content,
    ).toMatchObject([
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [
              { type: "paragraph", content: [{ type: "text", text: "項目" }] },
            ],
          },
        ],
      },
    ]);
  });
});

describe("中央・詳細欄・小さい欄の読み方", () => {
  it.each(PLAIN_BODIES)("$name は同じ段落の列になる", ({ raw, lines }) => {
    const read = readDetailContent(raw);
    if (!read.readable) throw new Error("読めない本文");
    const detail = new Editor({
      extensions: getDetailEditorExtensions(),
      content: read.content,
    });
    const basic = new Editor({
      extensions: [StarterKit.configure(), AuthorshipMark],
      content: readStoredBody(raw),
    });

    expect(lineShape(detail.getJSON())).toEqual(expectedShape(lines));
    expect(lineShape(basic.getJSON())).toEqual(expectedShape(lines));
    // 詳細欄の断片は HTML で保存する。
    const again = readDetailContent(serializeSnippet(detail.state.doc));
    if (!again.readable) throw new Error("読めない本文");
    detail.commands.setContent(again.content, { emitUpdate: false });
    expect(lineShape(detail.getJSON())).toEqual(expectedShape(lines));
    detail.destroy();
    basic.destroy();
  });

  it("中央の schema は小さい欄の schema の段落を作れる", () => {
    const schema = getSchema([StarterKit.configure(), AuthorshipMark]);

    expect(() =>
      schema.nodeFromJSON(readStoredBody("<p>a</p>") as JSONContent).check(),
    ).not.toThrow();
  });
});

describe("画面の保存が作る断片の HTML は、読み直しても HTML のまま", () => {
  const text = (value: string): JSONContent => ({ type: "text", text: value });
  const para = (value?: string): JSONContent =>
    value === undefined
      ? { type: "paragraph" }
      : { type: "paragraph", content: [text(value)] };

  it.each([
    ["空の段落", [para(), para("本文")], ["paragraph", "paragraph"]],
    ["末尾が空の段落", [para("本文"), para()], ["paragraph", "paragraph"]],
    [
      "表",
      [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [{ type: "tableHeader", content: [para("見出し")] }],
            },
            {
              type: "tableRow",
              content: [{ type: "tableCell", content: [para("本文")] }],
            },
          ],
        },
      ],
      ["table"],
    ],
    [
      "箇条書き",
      [
        {
          type: "bulletList",
          content: [{ type: "listItem", content: [para("項目")] }],
        },
      ],
      ["bulletList"],
    ],
    [
      "コード",
      [{ type: "codeBlock", content: [text("let x = 1;")] }],
      ["codeBlock"],
    ],
  ])("%s は平文と取り違えず、構造のまま読む", async (_, content, types) => {
    central.commands.setContent(
      { type: "doc", content },
      { emitUpdate: false },
    );
    const html = central.getHTML();
    expect(isPlainSnippetWithBlockStart(html)).toBe(false);

    const { json } = await open("snippet", html);
    // 末尾のブロックの後には、エディタが空の段落を足す（既存の挙動）。先頭の構造だけを比べる。
    const leading = json.content?.slice(0, types.length) ?? [];
    expect(leading.map((node) => node.type)).toEqual(types);
  });

  it("属性付きの段落（段落の字下げの style）も HTML として読む", async () => {
    const html = '<p style="text-indent: 0">本文</p>';
    expect(isPlainSnippetWithBlockStart(html)).toBe(false);

    const { json } = await open("snippet", html);
    expect(json.content?.map((node) => node.type)).toEqual(["paragraph"]);
    expect(json.content?.[0]?.content?.[0]).toMatchObject({ text: "本文" });
  });
});

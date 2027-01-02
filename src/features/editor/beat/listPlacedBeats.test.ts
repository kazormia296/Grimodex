// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { createElement } from "react";
import { render } from "@testing-library/react";
import { PlacedBeatList } from "../PlacedBeatList";
import {
  extractPlacedBeatPreview,
  extractPlacedBeatPreviewFromDoc,
} from "./placedBeatPreview";
import {
  buildSceneBeatIndex,
  placedBeatPreviewFromIndex,
} from "./sceneBeatIndex";
import { extractUnplacedBeatPreview } from "./unplacedBeatPreview";
import { getEditorExtensions } from "@/features/editor/extensions";
import {
  extractBeatTextFromJson,
  extractBeatTextFromNode,
  listPlacedBeats,
  listPlacedBeatsFromJson,
} from "./listPlacedBeats";

function sceneBeat(
  id: string,
  text: string,
  beatType = "free",
  pov: string | null = null,
) {
  return {
    type: "sceneBeat",
    attrs: { id, beatType, pov, collapsed: false },
    content: [{ type: "text", text }],
  };
}

function paragraph(text: string) {
  return { type: "paragraph", content: [{ type: "text", text }] };
}

describe("listPlacedBeatsFromJson", () => {
  it("doc が null/undefined なら空配列を返す", () => {
    expect(listPlacedBeatsFromJson(null)).toEqual([]);
    expect(listPlacedBeatsFromJson(undefined)).toEqual([]);
  });

  it("content を持たない doc は空配列を返す", () => {
    expect(listPlacedBeatsFromJson({ type: "doc" })).toEqual([]);
  });

  it("sceneBeat が無い doc は空配列を返す", () => {
    const doc = {
      type: "doc",
      content: [paragraph("hello"), paragraph("world")],
    };
    expect(listPlacedBeatsFromJson(doc)).toEqual([]);
  });

  it("複数 sceneBeat を doc 順に列挙し index を 1-origin で振る", () => {
    const doc = {
      type: "doc",
      content: [
        paragraph("intro"),
        sceneBeat("b1", "first"),
        paragraph("between"),
        sceneBeat("b2", "second"),
      ],
    };
    const result = listPlacedBeatsFromJson(doc);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      beatId: "b1",
      index: 1,
      instructions: "first",
      beatType: "free",
      povCharacterId: null,
    });
    expect(result[1]).toMatchObject({
      beatId: "b2",
      index: 2,
      instructions: "second",
    });
  });

  it("attrs.id が無い sceneBeat はスキップする", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "sceneBeat",
          attrs: {},
          content: [{ type: "text", text: "no id" }],
        },
        sceneBeat("b1", "with id"),
      ],
    };
    const result = listPlacedBeatsFromJson(doc);
    expect(result).toHaveLength(1);
    expect(result[0].beatId).toBe("b1");
    expect(result[0].index).toBe(1);
  });

  it("不正な beatType は free にフォールバックする", () => {
    const doc = {
      type: "doc",
      content: [sceneBeat("b1", "x", "bogus")],
    };
    expect(listPlacedBeatsFromJson(doc)[0].beatType).toBe("free");
  });

  it("povCharacterId は attrs.pov 文字列のときだけ採用する", () => {
    const doc = {
      type: "doc",
      content: [
        sceneBeat("b1", "x", "free", "char-1"),
        sceneBeat("b2", "y", "free", null),
      ],
    };
    const result = listPlacedBeatsFromJson(doc);
    expect(result[0].povCharacterId).toBe("char-1");
    expect(result[1].povCharacterId).toBeNull();
  });

  it("beatPos は doc 順で単調増加する（順序付け用途）", () => {
    const doc = {
      type: "doc",
      content: [
        paragraph("intro"),
        sceneBeat("b1", "first"),
        paragraph("middle"),
        sceneBeat("b2", "second"),
      ],
    };
    const result = listPlacedBeatsFromJson(doc);
    expect(result[0].beatPos).toBeLessThan(result[1].beatPos);
  });

  it("ネストされた content (text 内に text を持たない) も textContent が抽出できる", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "sceneBeat",
          attrs: { id: "b1", beatType: "free", pov: null },
          content: [
            { type: "text", text: "hello " },
            { type: "text", text: "world" },
          ],
        },
      ],
    };
    expect(listPlacedBeatsFromJson(doc)[0].instructions).toBe("hello world");
  });

  it("@mention は @ラベル に展開して instructions に残す", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "sceneBeat",
          attrs: { id: "b1", beatType: "free", pov: null },
          content: [
            {
              type: "mention",
              attrs: { id: "char-1", label: "主人公", role: "actor" },
            },
            { type: "text", text: " が裏切る" },
          ],
        },
      ],
    };
    expect(listPlacedBeatsFromJson(doc)[0].instructions).toBe(
      "@主人公 が裏切る",
    );
  });

  it.each([{ id: "char-1" }, { id: "char-1", label: "" }])(
    "表示名のない mention は指示文に何も足さない: %j",
    (attrs) => {
      const doc = {
        type: "doc",
        content: [
          {
            type: "sceneBeat",
            attrs: { id: "b1" },
            content: [{ type: "mention", attrs }],
          },
        ],
      };
      expect(listPlacedBeatsFromJson(doc)[0].instructions).toBe("");
    },
  );
});

describe("extractBeatTextFromJson", () => {
  it("undefined → 空文字", () => {
    expect(extractBeatTextFromJson(undefined)).toBe("");
  });

  it("text と mention を混在して直列化する", () => {
    expect(
      extractBeatTextFromJson([
        { type: "text", text: "ここで " },
        { type: "mention", attrs: { id: "c1", label: "朱音" } },
        { type: "text", text: " が登場" },
      ]),
    ).toBe("ここで @朱音 が登場");
  });
});

describe("extractBeatTextFromNode / listPlacedBeats (live doc)", () => {
  function createEditorWithMentionBeat() {
    const editor = new Editor({
      extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
      content: "",
    });
    editor.commands.insertContent({
      type: "sceneBeat",
      attrs: { id: "b1", beatType: "free", pov: null, collapsed: false },
      content: [
        { type: "mention", attrs: { id: "c2" } },
        {
          type: "mention",
          attrs: { id: "char-1", label: "主人公", role: "actor" },
        },
        { type: "mention", attrs: { id: "c3", label: "" } },
        { type: "text", text: " が裏切る" },
      ],
    });
    return editor;
  }

  it("編集中と保存済みの一覧にルビの親文字を含める", () => {
    const editor = new Editor({
      extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
      content: {
        type: "doc",
        content: [
          {
            type: "sceneBeat",
            attrs: { id: "b1" },
            content: [
              { type: "ruby", attrs: { base: "朱音", annotation: "あかね" } },
            ],
          },
        ],
      },
    });
    expect.soft(listPlacedBeats(editor.state.doc)[0].instructions).toBe("朱音");
    expect
      .soft(listPlacedBeatsFromJson(editor.getJSON())[0].instructions)
      .toBe("朱音");
    const view = render(createElement(PlacedBeatList, { editor }));
    expect.soft(view.queryByText("朱音")).not.toBeNull();
    view.unmount();
    const doc = editor.state.doc;
    const preview = '["朱音"]';
    expect.soft(extractPlacedBeatPreviewFromDoc(doc)).toBe(preview);
    expect.soft(extractPlacedBeatPreview(editor.getJSON())).toBe(preview);
    expect
      .soft(placedBeatPreviewFromIndex(buildSceneBeatIndex(doc)))
      .toBe(preview);
    expect(
      extractUnplacedBeatPreview([
        { content: editor.getJSON().content![0].content! },
      ]),
    ).toBe(preview);
    editor.destroy();
  });

  it("live doc でも mention を @ラベル に展開する", () => {
    const editor = createEditorWithMentionBeat();
    const beats = listPlacedBeats(editor.state.doc);
    expect(beats).toHaveLength(1);
    expect(beats[0].instructions).toBe("@主人公 が裏切る");
    editor.destroy();
  });

  it("extractBeatTextFromNode は textContent が落とす mention を含める", () => {
    const editor = createEditorWithMentionBeat();
    let extracted = "";
    editor.state.doc.descendants((node) => {
      if (node.type.name === "sceneBeat") {
        // regression 対象: node.textContent は " が裏切る" になる
        expect(node.textContent).not.toContain("主人公");
        extracted = extractBeatTextFromNode(node);
        return false;
      }
      return true;
    });
    expect(extracted).toBe("@主人公 が裏切る");
    editor.destroy();
  });
});

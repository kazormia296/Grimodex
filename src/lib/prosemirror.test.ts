import { describe, expect, it } from "vitest";
import { htmlMention, sceneDoc } from "./__fixtures__/sceneBodies";
import {
  mentionIdsInDocs,
  prosemirrorToThreadNoteText,
  prosemirrorToSceneText,
  prosemirrorToText,
  tiptapContentFromDb,
} from "./prosemirror";

describe("tiptapContentFromDb", () => {
  it("parses ProseMirror JSON string into object for TipTap", () => {
    const raw = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "hello" }],
        },
      ],
    });
    const out = tiptapContentFromDb(raw);
    expect(out).toEqual(JSON.parse(raw));
  });

  it("returns empty for empty or {}", () => {
    expect(tiptapContentFromDb("")).toBe("");
    expect(tiptapContentFromDb("{}")).toBe("");
  });

  it("passes through non-JSON (e.g. HTML) unchanged", () => {
    const html = "<p>x</p>";
    expect(tiptapContentFromDb(html)).toBe(html);
  });
});

describe("場面とノートの本文", () => {
  const name = `船<b>&amp;"'`;
  const names = new Map([
    ["pilot", name],
    ["s1", "今の題"],
  ]);
  const span = htmlMention("pilot");

  it("doc JSON は場面だけに親文字を残し、ビートと空段落を従来どおり読む", () => {
    expect(prosemirrorToSceneText(sceneDoc, names)).toBe(`前@${name}港後\n拍`);
    expect(prosemirrorToSceneText(sceneDoc)).toBe("前港後\n拍");
    expect(prosemirrorToThreadNoteText(sceneDoc, names)).toBe(
      `前@${name}後\n拍`,
    );
    expect(prosemirrorToText(sceneDoc)).toBe("前後\n拍");
  });

  it("HTML の親文字・改行・見出し・箇条書きは断片と同じ平文にする", () => {
    const raw =
      "<h2>題</h2><ul><li><ruby>港<rt>みなと</rt></ruby><br>波</li><li>船</li></ul>";
    expect(prosemirrorToText(raw)).toBe("題\n港\n波\n船\n");
  });

  it.each(["", "文字", "  <p>"])(
    "HTML の言及だけを今の名前か空にする：%s",
    (prefix) => {
      const raw =
        prefix +
        span +
        `<SPAN DATA-KIND='scene' DATA-TYPE = 'mention' data-id='s1'>旧題</SPAN>` +
        htmlMention("closed") +
        "後";
      const before = prefix.replace("<p>", "");
      expect(mentionIdsInDocs([raw, raw])).toEqual(["pilot", "closed"]);
      expect(prosemirrorToSceneText(raw, names)).toBe(`${before}@${name}後`);
      expect(prosemirrorToThreadNoteText(raw, names)).toBe(
        `${before}@${name}後`,
      );
      expect(prosemirrorToSceneText(raw)).toBe(`${before}後`);
      expect(prosemirrorToText(raw)).toBe(`${before}後`);
    },
  );

  it("HTML の閉じない言及は段落末まで空にする", () => {
    const raw = `<p>前${span.replace("</span>", "")}</p><p>後</p>`;
    expect(prosemirrorToSceneText(raw, names)).toBe("前\n後\n");
    expect(mentionIdsInDocs([raw])).toEqual([]);
  });

  it("HTML で実際に出した名前だけ、最終平文の UTF-16 位置で知らせる", () => {
    const raw = `<p>𠮷&amp;<b>赤</b><br><script>${span}</script>${span}／${span}</p>`;
    const seen: [string, number][] = [];
    expect(
      prosemirrorToSceneText(raw, names, (id, at) => seen.push([id, at])),
    ).toBe(`𠮷&赤\n@${name}／@${name}\n`);
    expect(seen).toEqual([
      ["pilot", 5],
      ["pilot", 7 + name.length],
    ]);
  });

  it.each([
    [`前<span data-type=mention data-id=pilot>@旧</span>後`, "前"],
    [`前<span class=mention>x</span>${span}後`, "前"],
    [`前<span title='<span data-type="mention">@旧'>x</span>後`, "前x後"],
  ])("属性の書き方を読めない言及も HTML として隠す：%s", (raw, expected) => {
    expect(prosemirrorToSceneText(raw, names)).toBe(expected);
  });

  it("HTML の中の比較記号と、その後の文を残す", () => {
    expect(prosemirrorToSceneText(`a<b の話。${span}が来る`, names)).toBe(
      `a<b の話。@${name}が来る`,
    );
    expect(prosemirrorToText("<p>x<y と書いた</p><p>次</p>")).toBe(
      "x<y と書いた\n次\n",
    );
  });

  it.each([
    ["<p>前<!-- 作者のメモ -->後</p>", "前後\n"],
    ["<p>前<?xml a?>後</p>", "前後\n"],
    ["<p>前<script>秘</script x>後</p><p>次</p>", "前後\n次\n"],
  ])("HTML の画面に出ない部分を平文に含めない：%s", (raw, expected) => {
    expect(prosemirrorToSceneText(raw, names)).toBe(expected);
    expect(prosemirrorToText(raw)).toBe(expected);
  });

  it("名前の引用符を、前の記号の属性として読まない", () => {
    const quoted = new Map([["pilot", "O'Brien"]]);
    expect(
      prosemirrorToSceneText(`<p>x<y ${span} 後</p><p>it's > 次</p>`, quoted),
    ).toBe("x<y @O'Brien 後\nit's > 次\n");
  });

  it("平文・JSON の値・壊れた doc を HTML として読まない", () => {
    for (const text of [
      "<span と書いた",
      "<span>mention</span>",
      "「<x> は記号」",
      "",
    ]) {
      expect(prosemirrorToSceneText(text, names)).toBe(text);
    }
    for (const raw of ["2024", "{}"])
      expect(prosemirrorToSceneText(raw, names)).toBe("");
    const broken = ` {"type":"mention",${span}`;
    expect(prosemirrorToSceneText(broken, names)).toBe("");
    expect(prosemirrorToSceneText(broken)).toBe(broken);
    expect(
      mentionIdsInDocs([broken, JSON.stringify({ type: "doc", text: span })]),
    ).toEqual([]);
  });
});

describe("prosemirrorToSceneText", () => {
  it("名前を渡したときだけ、項目の言及を今の名前で読み、親文字と改行を保つ", () => {
    const mention = (id: string, kind?: string) => ({
      type: "mention",
      attrs: { id, kind, label: "旧名" },
    });
    const raw = JSON.stringify({
      type: "doc",
      content: [
        { type: "heading", content: [mention("a")] },
        {
          type: "paragraph",
          content: [
            mention("b", "codex"),
            mention("missing"),
            mention("a", "scene"),
            mention("b", "note"),
            { type: "text", text: "は" },
            { type: "ruby", attrs: { base: "港", annotation: "みなと" } },
          ],
        },
      ],
    });
    const names = new Map([
      ["a", "東岸"],
      ["b", "紺"],
    ]);
    expect(prosemirrorToSceneText(raw)).toBe("\nは港\n");
    expect(prosemirrorToSceneText(raw, names)).toBe("@東岸\n@紺は港\n");
    expect(prosemirrorToText(raw)).toBe("\nは\n");
  });

  it("言及の隣に壊れた節があっても、名前表を使う経路は保存 JSON を返さない", () => {
    const raw = JSON.stringify({
      type: "doc",
      content: [
        { type: "mention", attrs: { id: "hidden", label: "旧名" } },
        null,
      ],
    });
    expect(prosemirrorToSceneText(raw)).toBe(raw);
    expect(prosemirrorToSceneText(raw, new Map())).toBe("");
    expect(prosemirrorToSceneText(raw.slice(0, -1), new Map())).toBe("");
    expect(prosemirrorToSceneText("旧形式の平文", new Map())).toBe(
      "旧形式の平文",
    );
  });
});

describe("prosemirrorToText", () => {
  it("場面の読み取りだけに親文字を入れ、注釈位置と照合に使う本文は変えない", () => {
    const raw = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "heading",
          content: [
            { type: "ruby", attrs: { base: "𠮷田", annotation: "よしだ" } },
          ],
        },
        {
          type: "paragraph",
          content: [
            { type: "ruby", attrs: { annotation: "よみ" } },
            { type: "ruby", attrs: { base: 123 } },
            { type: "mention", attrs: { base: "別の属性" } },
            { type: "text", text: "次" },
          ],
        },
      ],
    });
    expect(prosemirrorToText(raw)).toBe("\n次\n");
    expect(prosemirrorToSceneText(raw)).toBe("𠮷田\n次\n");
  });

  const text = { type: "text", text: "本文" };
  const paragraph = { type: "paragraph", content: [text] };
  it.each([
    ["段落のみ", [paragraph]],
    ["見出し", [{ type: "heading", content: [text] }]],
    [
      "ハードブレイク",
      [{ type: "paragraph", content: [text, { type: "hardBreak" }, text] }],
    ],
    ["複数段落", [paragraph, paragraph]],
    ["空の doc", []],
  ])("ルビの無い文書では改行も含めて一致する：%s", (_, content) => {
    const raw = JSON.stringify({ type: "doc", content });
    expect(prosemirrorToSceneText(raw)).toBe(prosemirrorToText(raw));
  });

  it("前後の文字にルビの親文字だけをつなぐ", () => {
    const raw = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "新" },
            { type: "ruby", attrs: { base: "東京", annotation: "とうきょう" } },
            { type: "text", text: "駅" },
          ],
        },
      ],
    });
    expect(prosemirrorToSceneText(raw)).toBe("新東京駅\n");
  });

  it("extracts text from ProseMirror JSON string", () => {
    const raw = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "a" }],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "b" }],
        },
      ],
    });
    expect(prosemirrorToText(raw).trim()).toBe("a\nb");
  });
});

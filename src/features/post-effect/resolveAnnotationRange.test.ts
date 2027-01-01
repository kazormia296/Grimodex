// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { Schema } from "@tiptap/pm/model";
import { prosemirrorToText } from "@/lib/prosemirror";
import {
  buildRawText,
  locateAnnotation,
  normalizeWithMap,
  resolveAnnotationRange,
} from "./resolveAnnotationRange";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      content: "inline*",
      toDOM: () => ["p", 0],
    },
    text: { group: "inline" },
  },
});

function makeDoc(...paragraphs: string[]) {
  return schema.node(
    "doc",
    null,
    paragraphs.map((t) =>
      schema.node("paragraph", null, t ? [schema.text(t)] : []),
    ),
  );
}

describe("resolveAnnotationRange", () => {
  it("returns null when textSnapshot is null and no PM-position fallback fits", () => {
    const doc = makeDoc("abcdef");
    expect(
      resolveAnnotationRange(doc, {
        rangeStart: 0,
        rangeEnd: 0,
        textSnapshot: null,
      }),
    ).toBeNull();
  });

  it("trusts existing PM positions when text at [from, to] equals textSnapshot", () => {
    // <p>abcdef</p>: PM positions — 0=before<p>, 1=a, 2=b, 3=c, 4=d, 5=e, 6=f, 7=after<p>
    const doc = makeDoc("abcdef");
    const r = resolveAnnotationRange(doc, {
      rangeStart: 2,
      rangeEnd: 5,
      textSnapshot: "bcd",
    });
    expect(r).toEqual({ from: 2, to: 5 });
  });

  it("resolves Japanese text via textSnapshot search even when stored range is byte-offset garbage", () => {
    const doc = makeDoc("こんにちは世界");
    // Bogus byte-offset-style range: 「は」 at byte 12 in plain text, but PM
    // position for 「は」 is 5 (=1 + 4 chars before).
    const r = resolveAnnotationRange(doc, {
      rangeStart: 12,
      rangeEnd: 15,
      textSnapshot: "は",
    });
    expect(r).toEqual({ from: 5, to: 6 });
  });

  it("picks the occurrence at the stored position when there are duplicates", () => {
    // <p>foo bar foo bar foo</p>: text spans 19 chars.
    const doc = makeDoc("foo bar foo bar foo");
    // Hint near the second "foo" (index 8 in flat string).
    const r = resolveAnnotationRange(doc, {
      rangeStart: 8,
      rangeEnd: 11,
      textSnapshot: "foo",
    });
    // PM pos = 1 + 8 = 9.
    expect(r).toEqual({ from: 9, to: 12 });
  });

  it("returns null when textSnapshot is not present in the doc", () => {
    const doc = makeDoc("hello world");
    expect(
      resolveAnnotationRange(doc, {
        rangeStart: 0,
        rangeEnd: 5,
        textSnapshot: "missing",
      }),
    ).toBeNull();
  });

  it("translates flat index across paragraph boundaries to correct PM positions", () => {
    // <p>abc</p><p>def</p>
    // PM positions: 0=<p>, 1=a, 2=b, 3=c, 4=</p>, 5=<p>, 6=d, 7=e, 8=f, 9=</p>
    const doc = makeDoc("abc", "def");
    const r = resolveAnnotationRange(doc, {
      rangeStart: 100,
      rangeEnd: 103,
      textSnapshot: "def",
    });
    expect(r).toEqual({ from: 6, to: 9 });
  });

  it("returns null when both textSnapshot is empty and existing range mismatches", () => {
    const doc = makeDoc("abc");
    expect(
      resolveAnnotationRange(doc, {
        rangeStart: 0,
        rangeEnd: 3,
        textSnapshot: "",
      }),
    ).toBeNull();
  });

  it("falls back to search when stored PM range is out of bounds", () => {
    const doc = makeDoc("hello");
    // 999 > docSize: fall back to textSnapshot search.
    const r = resolveAnnotationRange(doc, {
      rangeStart: 999,
      rangeEnd: 1004,
      textSnapshot: "ello",
    });
    expect(r).toEqual({ from: 2, to: 6 });
  });
});

const rubySchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      content: "inline*",
      toDOM: () => ["p", 0],
    },
    text: { group: "inline" },
    // 改行を出さないブロック（sceneBeat の形）。次の段落と平文の上で地続きになる。
    note: {
      group: "block",
      content: "inline*",
      toDOM: () => ["div", 0],
    },
    ruby: {
      group: "inline",
      inline: true,
      atom: true,
      attrs: { base: { default: "" }, annotation: { default: "" } },
      toDOM: () => ["ruby", 0],
    },
  },
});

describe("resolveAnnotationRange（ルビをまたぐ引用）", () => {
  it("ルビの親文字をまたいで一致する引用は選ばない（A1）", () => {
    // 平文は「春のの色」（ルビの親文字「海」は平文に入らない）。「のの」はルビをまたぐので、
    // 置換するとルビが消える。適用しない（null）。
    const doc = rubySchema.node("doc", null, [
      rubySchema.node("paragraph", null, [
        rubySchema.text("春の"),
        rubySchema.node("ruby", { base: "海", annotation: "うみ" }),
        rubySchema.text("の色"),
      ]),
    ]);
    const r = resolveAnnotationRange(doc, {
      rangeStart: 3,
      rangeEnd: 5,
      textSnapshot: "のの",
    });
    expect(r).toBeNull();
  });

  it("ルビをまたがない同じ平文の引用は、そのまま選ぶ", () => {
    const doc = rubySchema.node("doc", null, [
      rubySchema.node("paragraph", null, [
        rubySchema.text("春の"),
        rubySchema.node("ruby", { base: "海", annotation: "うみ" }),
        rubySchema.text("の色"),
      ]),
    ]);
    const r = resolveAnnotationRange(doc, {
      rangeStart: 6,
      rangeEnd: 8,
      textSnapshot: "の色",
    });
    // PM: 0=<p>, 1=春, 2=の, 3=ルビ, 4=の, 5=色
    expect(r).toEqual({ from: 4, to: 6 });
  });
});

describe("resolveAnnotationRange（保存位置の換算と選び方）", () => {
  it("保存位置（UTF-8 バイト）を平文の単位に換算し、ぴったり合う一致を選ぶ（A2）", () => {
    // 平文「\u3000𠮷田に合う。靴が合う。」。「合う」は二つ。13 バイトは一つ目の「合」。
    const doc = makeDoc("\u3000𠮷田に合う。靴が合う。");
    const r = resolveAnnotationRange(doc, {
      rangeStart: 13,
      rangeEnd: 15,
      textSnapshot: "合う",
    });
    // PM: 0=<p>, 1=\u3000, 2-3=𠮷, 4=田, 5=に, 6=合, 7=う
    expect(r).toEqual({ from: 6, to: 8 });
  });

  it("ぴったり合う位置が無く、候補が複数なら適用しない（近い物は選ばない）", () => {
    const doc = makeDoc("甲乙甲乙");
    expect(
      resolveAnnotationRange(doc, {
        rangeStart: 100,
        rangeEnd: 101,
        textSnapshot: "甲",
      }),
    ).toBeNull();
  });

  it("保存位置が無く、候補が複数なら適用しない", () => {
    const doc = makeDoc("甲乙甲乙");
    expect(
      resolveAnnotationRange(doc, {
        rangeStart: null,
        rangeEnd: null,
        textSnapshot: "甲",
      }),
    ).toBeNull();
  });

  it("ぴったり合う位置が無くても、候補が一つならそれを選ぶ", () => {
    const doc = makeDoc("甲乙丙");
    expect(
      resolveAnnotationRange(doc, {
        rangeStart: 100,
        rangeEnd: 101,
        textSnapshot: "丙",
      }),
    ).toEqual({ from: 3, to: 4 });
  });

  it("二段落目の一致は、段落の区切りを含む平文の位置で換算する", () => {
    // 平文「甲乙\n甲丙\n」。二つ目の「甲」は平文の 3 単位目、保存位置は 7 バイト。
    const doc = makeDoc("甲乙", "甲丙");
    const r = resolveAnnotationRange(doc, {
      rangeStart: 7,
      rangeEnd: 10,
      textSnapshot: "甲",
    });
    // PM: 0=<p>, 1=甲, 2=乙, 3=</p>, 4=<p>, 5=甲
    expect(r).toEqual({ from: 5, to: 6 });
  });
});

const rubyDoc = () =>
  rubySchema.node("doc", null, [
    rubySchema.node("paragraph", null, [
      rubySchema.text("春の"),
      rubySchema.node("ruby", { base: "海", annotation: "うみ" }),
      rubySchema.text("の色"),
    ]),
  ]);

describe("正規化と平文（Rust の normalize_ws_indexed と同じ規則）", () => {
  // 期待値は src-tauri/crates/grimodex-post-effect/src/lib.rs:2059-2090 の関数を
  // そのまま rustc で走らせた結果（文字ごとの UTF-16 位置の組）から取った。
  it("全角空白は半角空白一つにまとめ、元の全角空白の位置を写す", () => {
    const n = normalizeWithMap("甲\u3000乙");
    expect(n.text).toBe("甲 乙");
    expect(n.map).toEqual([0, 1, 2, 3]);
  });

  it("空の段落は平文に改行を入れず、段落の区切りは空白として写す", () => {
    const raw = buildRawText(makeDoc("甲", "", "乙")).text;
    expect(raw).toBe("甲\n乙\n");
    const n = normalizeWithMap(raw);
    expect(n.text).toBe("甲 乙");
    expect(n.map).toEqual([0, 1, 2, 4]);
  });

  it("絵文字（サロゲート対）は二単位とも先頭の位置を写す", () => {
    const n = normalizeWithMap("🙂甲");
    expect(n.text).toBe("🙂甲");
    expect(n.map).toEqual([0, 0, 2, 3]);
  });

  it("結合文字は落とさず、基底の文字と同じ位置を保つ", () => {
    const n = normalizeWithMap("か\u3099甲");
    expect(n.text).toBe("か\u3099甲");
    expect(n.map).toEqual([0, 1, 2, 3]);
  });

  it("ルビの親文字は平文に入らず、改行は末尾の空白として落ちる", () => {
    const raw = buildRawText(rubyDoc()).text;
    expect(raw).toBe("春のの色\n");
    const n = normalizeWithMap(raw);
    expect(n.text).toBe("春のの色");
    expect(n.map).toEqual([0, 1, 2, 3, 5]);
  });

  it("平文は prosemirrorToText と同じ（段落・空の段落・ルビ）", () => {
    for (const doc of [makeDoc("甲", "", "乙"), rubyDoc()]) {
      expect(buildRawText(doc).text).toBe(
        prosemirrorToText(JSON.stringify(doc.toJSON())),
      );
    }
  });
});

describe("resolveAnnotationRange（使えない一致と、唯一性の数え方）", () => {
  const twoParagraphs = () =>
    rubySchema.node("doc", null, [
      rubySchema.node("paragraph", null, [
        rubySchema.text("春の"),
        rubySchema.node("ruby", { base: "海", annotation: "うみ" }),
        rubySchema.text("の色"),
      ]),
      rubySchema.node("paragraph", null, [
        rubySchema.text("とはいうものの、寒い。"),
      ]),
    ]);

  it("保存位置に合う一致がルビをまたぐなら、別の段落の一致へは移らない", () => {
    // 平文「春のの色」の「のの」は、保存位置 3 バイトでルビをまたぐ。別段落の「ものの」は使えるが、
    // 保存位置に合うのはルビをまたぐ方なので、適用しない（null）。
    const r = resolveAnnotationRange(twoParagraphs(), {
      rangeStart: 3,
      rangeEnd: 5,
      textSnapshot: "のの",
    });
    expect(r).toBeNull();
  });

  it("保存位置に合う一致が無く一致が二つ、片方がルビをまたぐなら適用しない", () => {
    const r = resolveAnnotationRange(twoParagraphs(), {
      rangeStart: 6,
      rangeEnd: 8,
      textSnapshot: "のの",
    });
    expect(r).toBeNull();
  });

  it("改行を出さないブロックの境をまたぐ一致は使わない", () => {
    // 平文は「海へ行くくもり空の下。」。「くく」は、note の「行く」と段落の「くも」をまたぐ。
    const doc = rubySchema.node("doc", null, [
      rubySchema.node("note", null, [rubySchema.text("海へ行く")]),
      rubySchema.node("paragraph", null, [rubySchema.text("くもり空の下。")]),
    ]);
    const r = resolveAnnotationRange(doc, {
      rangeStart: 9,
      rangeEnd: 11,
      textSnapshot: "くく",
    });
    expect(r).toBeNull();
  });
});

describe("locateAnnotation（場所を決めることと、置き換えてよいかを分ける）", () => {
  it("保存位置が PM で一致していても、ルビをまたぐ時は置き換えず（規則 4・PM 保存の形）、場所は決める", () => {
    const doc = rubySchema.node("doc", null, [
      rubySchema.node("paragraph", null, [
        rubySchema.text("春の"),
        rubySchema.node("ruby", { base: "海", annotation: "うみ" }),
        rubySchema.text("の色"),
      ]),
    ]);
    // 平文は「春のの色」（ルビの親文字「海」は平文に入らない）。PM の 1〜7 がその全体で、ルビをまたぐ。
    // 保存位置がこの PM 範囲を指すので、場所は決まるが、ルビをまたぐので置き換えはしない。
    const located = locateAnnotation(doc, {
      rangeStart: 1,
      rangeEnd: 7,
      textSnapshot: "春のの色",
    });
    expect(located).toEqual({ from: 1, to: 7, replaceable: false });
    expect(
      resolveAnnotationRange(doc, {
        rangeStart: 1,
        rangeEnd: 7,
        textSnapshot: "春のの色",
      }),
    ).toBeNull();
  });

  it("改行をまたぐ一致は、場所は決まるが置き換えはできない", () => {
    const doc = makeDoc("前の段", "落の後");
    const located = locateAnnotation(doc, {
      rangeStart: null,
      rangeEnd: null,
      textSnapshot: "段\n落",
    });
    expect(located).not.toBeNull();
    expect(located!.replaceable).toBe(false);
    expect(
      resolveAnnotationRange(doc, {
        rangeStart: null,
        rangeEnd: null,
        textSnapshot: "段\n落",
      }),
    ).toBeNull();
  });

  it("追っている位置の文字が引用と一致しなければ、場所を決めない（別の一致へは移らない）", () => {
    const doc = makeDoc("会会 会う");
    // 追っている位置（1〜3）の文字は「会会」。引用の「会う」とは一致しない。
    expect(
      locateAnnotation(
        doc,
        { rangeStart: 0, rangeEnd: 6, textSnapshot: "会う" },
        { from: 1, to: 3 },
      ),
    ).toBeNull();
  });

  it("追っている位置が null（消えた）なら、保存位置があっても場所を決めない", () => {
    const doc = makeDoc("会う 会う");
    expect(
      locateAnnotation(
        doc,
        { rangeStart: 0, rangeEnd: 6, textSnapshot: "会う" },
        null,
      ),
    ).toBeNull();
  });
});

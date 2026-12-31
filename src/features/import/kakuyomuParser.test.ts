import { describe, it, expect } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { parseKakuyomuZip } from "./kakuyomuParser";
import { countFoldersInTree, countScenesInTree } from "./markdownParser";

function makeKakuyomuZip(files: Record<string, string>): Uint8Array {
  const input: Record<string, Uint8Array> = {};
  for (const [path, content] of Object.entries(files)) {
    input[path] = strToU8(content);
  }
  return zipSync(input);
}

const FLAT_ABOUT = `【タイトル】
小説タイトル

【作者名】
@grimodex

【ジャンル】
現代ファンタジー

【紹介文（1行）】
紹介文

【タグ】
- タグ1
- タグ2

【目次】
  1. 話数入力欄
`;

const FLAT_EPISODE = `【タイトル】
話数入力欄

【公開状態】
下書き

【本文（4行）】
\u3000本文
\u3000ルビ記法《きほう》
\u3000《《傍点》》
\u3000段落一字下げはただの全角スペース---------
`;

const NESTED_ABOUT = `【タイトル】
小説タイトル

【ジャンル】
現代ファンタジー

【紹介文（1行）】
紹介文

【公開日時】
2026-05-24 13:09:50（+09:00）

【目次】
§ 大見出し章追加
  1. 話数入力欄
  § 小見出し章追加
    2. 二話目
`;

const EPISODE_1 = `【タイトル】
話数入力欄

【本文（2行）】
第一話本文
`;

const EPISODE_2 = `【タイトル】
二話目

【本文（2行）】
第二話本文
`;

describe("parseKakuyomuZip", () => {
  it("parses flat structure (no chapter headers)", () => {
    const zip = makeKakuyomuZip({
      "about.txt": FLAT_ABOUT,
      "episode_0001.txt": FLAT_EPISODE,
    });
    const result = parseKakuyomuZip(zip);

    expect(result.flatStructure).toBe(true);
    expect(result.projectTitle).toBe("小説タイトル");
    expect(result.metadata.genre).toBe("現代ファンタジー");
    expect(result.metadata.outline).toBe("紹介文");
    expect(result.metadata.tags).toEqual(["タグ1", "タグ2"]);
    expect(countFoldersInTree(result.tree)).toBe(1);
    expect(countScenesInTree(result.tree)).toBe(1);
    expect(result.tree[0]?.kind).toBe("folder");
    if (result.tree[0]?.kind === "folder") {
      expect(result.tree[0].title).toBe("小説タイトル");
      expect(result.tree[0].children[0]?.kind).toBe("scene");
      if (result.tree[0].children[0]?.kind === "scene") {
        expect(result.tree[0].children[0].title).toBe("話数入力欄");
        expect(result.tree[0].children[0].bodyProseMirror).toContain("ruby");
      }
    }
  });

  it("本文中の見出しと空行を数え、タイトルを上書きしない", () => {
    const body = "【タイトル】\n\n【本文（1行）】\n末尾";
    const result = parseKakuyomuZip(
      makeKakuyomuZip({
        "about.txt": FLAT_ABOUT,
        "episode_0001.txt":
          `【タイトル】\n話1\n\n【本文（4行）】\n${body}\n`.replace(
            /\n/g,
            "\r\n",
          ),
      }),
    );
    expect(result.warnings).toEqual([]);
    expect(result.tree).toMatchObject([{ children: [{ title: "話1", body }] }]);
  });

  it("本文より前に出た【タイトル】以降も全行を残し、行数だけを警告する", () => {
    const body = "冒頭\n【タイトル】\nEND-ONLY";
    const result = parseKakuyomuZip(
      makeKakuyomuZip({
        "about.txt": FLAT_ABOUT,
        "episode_0001.txt": `【タイトル】\n話1\n【本文（1行）】\n${body}`,
      }),
    );
    expect(result.tree).toMatchObject([{ children: [{ title: "話1", body }] }]);
    expect(result.warnings).toEqual([
      "episode_0001.txt: 本文の行数が見出しの記載（1行）と異なります。ファイル内の3行を読み込みました。",
    ]);
  });

  const headingWarning =
    "episode_0001.txt: 【更新日時】から後ろは、本文に入れませんでした。続きの文が入っていないか、元のファイルで確かめてください。";

  it.each(["", "\n\u3000\n"])(
    "宣言行の直後の空行%jを飛ばした先が既知の節なら本文を終え、見出し名を知らせる",
    (gap) => {
      const result = parseKakuyomuZip(
        makeKakuyomuZip({
          "about.txt": FLAT_ABOUT,
          "episode_0001.txt": `【本文（1行）】\n本文\n${gap}【更新日時】\n2026-01-01`,
        }),
      );
      expect(result.tree).toMatchObject([{ children: [{ body: "本文" }] }]);
      expect(result.warnings).toEqual([headingWarning]);
    },
  );

  it.each([1, 2, 3])(
    "見出し直前の空行を除く1行にも含む3行にも合わない時だけ両方警告する（宣言%d行）",
    (lines) => {
      const result = parseKakuyomuZip(
        makeKakuyomuZip({
          "about.txt": FLAT_ABOUT,
          "episode_0001.txt": `【本文（${lines}行）】\r\n本文\r\n\r\n\u3000\r\n【更新日時】\r\n2026-01-01`,
        }),
      );
      expect(result.tree).toMatchObject([{ children: [{ body: "本文" }] }]);
      expect(result.warnings).toEqual(
        lines === 2
          ? [
              "episode_0001.txt: 本文の行数が見出しの記載（2行）と異なります。ファイル内の3行を読み込みました。",
              headingWarning,
            ]
          : [headingWarning],
      );
    },
  );

  it.each(["", "\n　\n"])(
    "本文を終えた見出しの後ろに文がなくても警告する（末尾: %j）",
    (tail) => {
      const result = parseKakuyomuZip(
        makeKakuyomuZip({
          "about.txt": FLAT_ABOUT,
          "episode_0001.txt": `【本文（1行）】\n本文\n【更新日時】${tail}`,
        }),
      );
      expect(result.tree).toMatchObject([{ children: [{ body: "本文" }] }]);
      expect(result.warnings).toEqual([headingWarning]);
    },
  );

  it("再登場した本文の見出しと続きも本文に残し、行数だけを警告する", () => {
    const body = "冒頭\n【本文（1行）】\n続き";
    const result = parseKakuyomuZip(
      makeKakuyomuZip({
        "about.txt": FLAT_ABOUT,
        "episode_0001.txt": `【本文（1行）】\n${body}`,
      }),
    );
    expect(result.tree).toMatchObject([{ children: [{ body }] }]);
    expect(result.warnings).toEqual([
      "episode_0001.txt: 本文の行数が見出しの記載（1行）と異なります。ファイル内の3行を読み込みました。",
    ]);
  });

  it.each([3, 5, 4])(
    "末尾の空行を除く3行か含む5行に一致する時だけ警告しない（宣言%d行）",
    (lines) => {
      const body = "冒頭\n\nEND-ONLY";
      const result = parseKakuyomuZip(
        makeKakuyomuZip({
          "about.txt": FLAT_ABOUT,
          "episode_0001.txt": `【本文（${lines}行）】\n${body}\n\n\u3000\n`,
        }),
      );
      expect(result.tree).toMatchObject([{ children: [{ body }] }]);
      expect(result.warnings).toEqual(
        lines === 4 ? [expect.stringContaining("episode_0001.txt")] : [],
      );
    },
  );

  it.each([1, 2, 4])(
    "本文が宣言の%d行と異なる場合も全行を残して警告する",
    (lines) => {
      const body = "冒頭\n【通知】\nEND-ONLY";
      const result = parseKakuyomuZip(
        makeKakuyomuZip({
          "about.txt": FLAT_ABOUT,
          "episode_0001.txt": `【タイトル】\n話1\n\n【本文（${lines}行）】\n${body}`,
        }),
      );
      expect(result.warnings).toEqual([
        expect.stringContaining("episode_0001.txt"),
      ]);
      expect(result.tree).toMatchObject([{ children: [{ body }] }]);
    },
  );

  it("parses nested chapter structure from toc", () => {
    const zip = makeKakuyomuZip({
      "about.txt": NESTED_ABOUT,
      "episode_0001.txt": EPISODE_1,
      "episode_0002.txt": EPISODE_2,
    });
    const result = parseKakuyomuZip(zip);

    // 試験データは2話とも本文の宣言が2行、実際は1行なので、行数の警告が2件出る。
    expect(result.warnings).toEqual([
      expect.stringContaining("episode_0001.txt"),
      expect.stringContaining("episode_0002.txt"),
    ]);
    expect(result.flatStructure).toBe(false);
    expect(countFoldersInTree(result.tree)).toBe(2);
    expect(countScenesInTree(result.tree)).toBe(2);

    const root = result.tree[0];
    expect(root?.kind).toBe("folder");
    if (root?.kind === "folder") {
      expect(root.title).toBe("大見出し章追加");
      expect(
        root.children.some(
          (c) => c.kind === "scene" && c.title === "話数入力欄",
        ),
      ).toBe(true);
      const sub = root.children.find((c) => c.kind === "folder");
      expect(sub?.kind).toBe("folder");
      if (sub?.kind === "folder") {
        expect(sub.title).toBe("小見出し章追加");
        expect(sub.children[0]?.kind).toBe("scene");
        if (sub.children[0]?.kind === "scene") {
          expect(sub.children[0].title).toBe("二話目");
        }
      }
    }
  });

  it("throws when about.txt is missing", () => {
    const zip = makeKakuyomuZip({ "episode_0001.txt": EPISODE_1 });
    expect(() => parseKakuyomuZip(zip)).toThrow(/about\.txt/);
  });
});

import { describe, it, expect } from "vitest";
import { zipSync, strToU8 } from "fflate";
import {
  parseMarkdownSingle,
  parseMarkdownZip,
  parseMarkdownMulti,
  countScenesInTree,
  countFoldersInTree,
} from "./markdownParser";
import { generateExport } from "@/features/export/exportEngine";
import { DEFAULT_EXPORT_SETTINGS } from "@/features/export/types";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { MAX_IMPORT_FOLDER_DEPTH } from "./importFileLimits";

function makeZip(files: Record<string, string>): Uint8Array {
  const input: Record<string, Uint8Array> = {};
  for (const [path, content] of Object.entries(files)) {
    input[path] = strToU8(content);
  }
  return zipSync(input);
}

function parseFolderAndZip(files: Record<string, string>) {
  const entries = Object.entries(files).map(([relPath, content]) => ({
    relPath,
    content,
  }));
  return [parseMarkdownMulti(entries), parseMarkdownZip(makeZip(files))];
}

const continuedLists = [
  ["箇条書きの閉じ忘れ", "- item\n  ```sh\n  code"],
  ["箇条書きの4桁の閉じ", "- a\n  ```\n  code\n    ```"],
  ["番号付きの4桁の開き", "1. a\n    ```sh\n    code\n   ```"],
  ["タブで始まる開き", "- a\n\t```sh\n\tcode\n  ```"],
] as const;
const nextBlock = "```\nTwo\n```";
const emptyAfterTitle = "# T\n#  \n## C\n### S\nB";
const yaml = "---\ntitle: 題\ntags:\n  - A\n- B\n\n---";

it.each(["", "title: 題\n"])(
  "区切り線の間の # 第一章を単一・フォルダ・ZIP の題名に残す（%j）",
  (key) => {
    const content = `---\n${key}# 第一章\n---\n本文`;
    const bodyMarkdown = `---\n${key}---\n本文`;
    expect(parseMarkdownSingle(content).chapters).toMatchObject([
      { title: "第一章", scenes: [{ bodyMarkdown }] },
    ]);
    for (const result of parseFolderAndZip({ "scene.md": content })) {
      expect(result.projectTitle).toBe("第一章");
      expect(result.tree).toMatchObject([{ title: "第一章", bodyMarkdown }]);
    }
  },
);

it("乱数で作った先頭部でも master が残した題名と本文を 3 経路で保つ", () => {
  let seed = 12345;
  for (let sample = 0; sample < 512; sample++) {
    const mark = sample % 2 ? "#" : "##";
    const parts = [
      "title: 題",
      "tags:\n  - A",
      "- B",
      "場所: 東京",
      "#注釈",
      "a:\n\n  字下げ。",
      "前書き。",
      `${mark} 第一章\n冒頭。`,
      mark === "#" ? "# 次章\n続き。" : "##  \n続き。",
    ];
    const prefix = Array.from({ length: 1 + (sample % 8) }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return parts[seed % parts.length];
    });
    const content = ["---", ...prefix, "---", `${mark} 結び`, "終。"].join(
      "\n",
    );

    // 見出しが一段だけなら、master の単一経路は最初の章から全行を保持する。
    const [, ...masterChapters] = content.split(`\n${mark} `);
    const { chapters } = parseMarkdownSingle(content);
    expect(chapters, content).toHaveLength(masterChapters.length);
    masterChapters.forEach((chapter, index) => {
      const [title, ...lines] = chapter.split("\n");
      const body = lines.join("\n");
      const actual = chapters[index]!;
      expect(actual.title, content).toBe(title!.trim() || "Untitled");
      // 今回は最初の場面に前書きが加わる場合がある。
      expect(actual.scenes, content).toHaveLength(1);
      expect(actual.scenes[0]?.title, content).toBe(actual.title);
      const imported = actual.scenes[0]?.bodyMarkdown;
      const retained = index === 0 ? imported?.slice(-body.length) : imported;
      expect(retained, content).toBe(body);
    });

    // master のフォルダ・ZIP は最初の H1 だけを題名に移す。
    const first = /^# (.+)$/m.exec(content);
    const title = first?.[1] ?? "scene";
    const bodyMarkdown = content.replace(/^# .+\n/m, "");
    for (const result of parseFolderAndZip({ "scene.md": content })) {
      expect(result.projectTitle, content).toBe(title);
      expect(result.tree, content).toMatchObject([{ title, bodyMarkdown }]);
    }
  }
});

describe("parseMarkdownSingle", () => {
  it.each(["\u3000", "\u00a0", "\u2028"])(
    "囲みの末尾の %j は開閉の判定だけで取り除く",
    (space) => {
      const fence = "```" + space;
      const body = [
        fence,
        "## Code",
        fence,
        "```js" + space,
        "## Text",
        fence,
      ].join("\n");
      expect(parseMarkdownSingle(`# C\n## S\n${body}`).chapters).toMatchObject([
        { title: "C", scenes: [{ title: "S", bodyMarkdown: body }] },
      ]);
    },
  );

  it.each(["\u2028", "\u2029"])(
    "題名の前の %j があっても章と本文を残す",
    (space) => {
      expect(parseMarkdownSingle(`# ${space}章\nBODY`).chapters).toMatchObject([
        { title: "章", scenes: [{ title: "章", bodyMarkdown: "BODY" }] },
      ]);
    },
  );

  it.each(["~~~ 回想", "~~~回想", "~~~ 回想 ~~~", "~~~md~~~", "~~~ md", "~~~"])(
    "%s は本文のまま、ほかの囲みだけを有効にする",
    (decoration) => {
      const body = "```\n## Code\n```\n" + decoration;
      const result = parseMarkdownSingle(`# C\n## S1\n${body}\n## S2\n~~~`);
      expect(result.chapters).toMatchObject([
        {
          scenes: [
            { title: "S1", bodyMarkdown: body },
            { title: "S2", bodyMarkdown: "~~~" },
          ],
        },
      ]);
    },
  );

  it.each([
    " ```\ncode\n```",
    "```\ncode\n ```",
    "\t```js\ncode\n\t```",
    "　```\ncode\n```",
    "~~~md\ncode\n~~~",
    "  ~~~~c++\ncode\n  ~~~~",
    "~~~A1+#._-　\ncode\n~~~",
    "- ```",
    "1. ```sh",
    "> ```",
    "文中の ```例``` です。",
    "~~~ 飾り ```",
    "> ~~~md",
    "文中の ~~~~c++　",
    "```回想\ncode\n```",
    "```js meta\ncode\n```",
    "```js```",
    "```",
  ])("%j があれば前後の対の中も見出しで分ける", (block) => {
    const result = parseMarkdownSingle(
      ["# C\n## S1\n```\n## Before\n```", block, "```js\n## After\n```"].join(
        "\n",
      ),
    );
    expect(result.chapters).toMatchObject([
      {
        scenes: [
          { title: "S1", bodyMarkdown: "```" },
          { title: "Before", bodyMarkdown: ["```", block, "```js"].join("\n") },
          { title: "After", bodyMarkdown: "```" },
        ],
      },
    ]);
  });

  it("印の直後に開いて行頭で閉じる二組の間でも場面を分ける", () => {
    const first = "- ```\n  One\n```";
    const second = "- ```\n  Two\n```";
    const result = parseMarkdownSingle(
      `# C\n## S1\n${first}\n## S2\n${second}`,
    );
    expect(result.chapters).toMatchObject([
      {
        title: "C",
        scenes: [
          { title: "S1", bodyMarkdown: first },
          { title: "S2", bodyMarkdown: second },
        ],
      },
    ]);
  });

  it("リストに字下げした閉じがあれば、前の囲みでも場面を分ける", () => {
    const list = "- ```sh\ncode\n  ```";
    const result = parseMarkdownSingle(
      "# C\n## S1\n```md\n## S2\n```\n" + list,
    );
    expect(result.chapters).toMatchObject([
      {
        scenes: [
          { title: "S1", bodyMarkdown: "```md" },
          { title: "S2", bodyMarkdown: "```\n" + list },
        ],
      },
    ]);
  });

  it.each(continuedLists)(
    "リストの続きの%sでも次の場面を分ける",
    (_, first) => {
      const result = parseMarkdownSingle(
        `# C\n## S1\n${first}\n## S2\n${nextBlock}`,
      );
      expect(result.chapters).toMatchObject([
        {
          title: "C",
          scenes: [
            { title: "S1", bodyMarkdown: first },
            { title: "S2", bodyMarkdown: nextBlock },
          ],
        },
      ]);
    },
  );

  it("リストの続きに字下げした開きがあれば後の対の中でも章を分ける", () => {
    const first = continuedLists[0][1];
    const second = "```md\n# x\n```";
    const result = parseMarkdownSingle(
      `# C\n## S1\n${first}\n# D\n## S2\n${second}`,
    );
    expect(result.chapters).toMatchObject([
      { title: "C", scenes: [{ title: "S1", bodyMarkdown: first }] },
      { title: "D", scenes: [{ title: "S2", bodyMarkdown: "```md" }] },
      { title: "x", scenes: [{ title: "x", bodyMarkdown: "```" }] },
    ]);
  });

  it.each(["\u2028", "\u2029"])(
    "行末の %j があっても章と本文を残す",
    (suffix) => {
      expect(parseMarkdownSingle(`# 章${suffix}\nBODY`).chapters).toMatchObject(
        [{ title: "章", scenes: [{ bodyMarkdown: "BODY" }] }],
      );
    },
  );

  it("行末の U+2028 があっても場面を分ける", () => {
    expect(
      parseMarkdownSingle("# C\n## S1\u2028\nOne\n## S2\nTwo").chapters,
    ).toMatchObject([
      {
        scenes: [
          { title: "S1", bodyMarkdown: "One" },
          { title: "S2", bodyMarkdown: "Two" },
        ],
      },
    ]);
  });

  it("作品名に続く同じ深さの空見出しから章を作らない", () => {
    const result = parseMarkdownSingle(emptyAfterTitle);
    expect(result.projectTitle).toBe("T");
    expect(result.chapters).toMatchObject([
      { title: "C", scenes: [{ title: "S" }] },
    ]);
  });

  it("parses canonical # title / ## chapter / ### scene", () => {
    const md = `# My Novel
by Author

## Act 1

### Opening

Hello **world**.

### Closing

The end.
`;
    const result = parseMarkdownSingle(md);
    expect(result.projectTitle).toBe("My Novel");
    expect(result.chapters).toHaveLength(1);
    expect(result.chapters[0]?.scenes).toHaveLength(2);
    expect(result.chapters[0]?.scenes[0]?.bodyMarkdown).toContain("Hello");
  });

  it("parses ## chapter / ### scene when min level is 2", () => {
    const md = `## Chapter One

### Scene A

Body A

## Chapter Two

### Scene B

Body B
`;
    const result = parseMarkdownSingle(md);
    expect(result.chapters).toHaveLength(2);
    expect(result.chapters[0]?.title).toBe("Chapter One");
    expect(result.chapters[0]?.scenes[0]?.title).toBe("Scene A");
  });

  it("parses # chapter / ## scene simplified form", () => {
    const md = `# Chapter

## Scene

Content here.
`;
    const result = parseMarkdownSingle(md);
    expect(result.chapters).toHaveLength(1);
    expect(result.chapters[0]?.scenes[0]?.bodyMarkdown).toBe("Content here.");
  });

  it.each([
    ["作品名の直後", "PRE"],
    ["同じ深さの見出しが続く場合", "PRE\n## T2"],
  ])("%s: 最初の章より前の本文を残す", (_, before) => {
    const body = "B\n```sh\n# x\n```";
    const result = parseMarkdownSingle(
      `## T\n${before}\n### C\n#### S\n${body}`,
    );
    expect(result.projectTitle).toBe("T");
    expect(result.chapters).toMatchObject([
      {
        title: "C",
        scenes: [{ title: "S", bodyMarkdown: `${before}\n${body}` }],
      },
    ]);
  });

  it("単一ファイルの場面内の「# 」を本文に残す", () => {
    const result = parseMarkdownSingle("# C\n## S1\nA\n# \nB");
    expect(result.chapters).toMatchObject([
      { title: "C", scenes: [{ title: "S1", bodyMarkdown: "A\n# \nB" }] },
    ]);
  });

  it("単一ファイルの先頭の「# 」で章の深さを変えない", () => {
    const result = parseMarkdownSingle("# \n## A\nx\n## B\ny");
    expect(result.chapters.map((chapter) => chapter.title)).toEqual(["A", "B"]);
  });

  it("空白2個の作品名から空の章を作らない", () => {
    const result = parseMarkdownSingle("#  \n## A\n### B\nx");
    expect(result.chapters).toMatchObject([
      { title: "A", scenes: [{ title: "B", bodyMarkdown: "x" }] },
    ]);
  });

  it("単一 Markdown: 正規の章・場面見出しがあってもコード内の # 行で分割しない", () => {
    const body = "Intro\n\n```\n# KEEP-COMMENT\ncode\n```";
    const parsed = parseMarkdownSingle(`# Chapter\n## First\n${body}`);
    expect(parsed.chapters).toMatchObject([
      { title: "Chapter", scenes: [{ title: "First", bodyMarkdown: body }] },
    ]);
  });

  it("フェンス内の見出しは階層の推定から除き、閉じた後の場面で分割する", () => {
    const body =
      "Intro\n\n```` C++\n### Example\n~~~\n```\n    ~~~~\n## Code\n`````";
    const parsed = parseMarkdownSingle(
      `# Chapter\n## First\n${body}\n## Second\nEnd`,
    );
    expect(parsed.chapters).toMatchObject([
      {
        title: "Chapter",
        scenes: [
          { title: "First", bodyMarkdown: body },
          { title: "Second", bodyMarkdown: "End" },
        ],
      },
    ]);
  });

  it("4 本の囲みの中の 3 本では閉じず、内側の見出しも本文に残す", () => {
    const body = "````\n```\n## 内側\n```\n## 外側の続き\n````";
    const result = parseMarkdownSingle(`# 章\n## 前\n${body}\n## 後\n本文`);
    expect(result.chapters).toMatchObject([
      {
        title: "章",
        scenes: [
          { title: "前", bodyMarkdown: body },
          { title: "後", bodyMarkdown: "本文" },
        ],
      },
    ]);
  });

  it("長い囲みに同じ記号の言語指定があれば前後とも見出しで分ける", () => {
    const body = "Intro\n\n````md\n### Example\n~~~\n``` text\n## Code\n`````";
    const result = parseMarkdownSingle(
      `# Chapter\n## First\n${body}\n## Second\nEnd`,
    );
    expect(result.chapters).toMatchObject([
      {
        title: "First",
        scenes: [
          { title: "First", bodyMarkdown: "Intro\n\n````md" },
          { title: "Example", bodyMarkdown: "~~~\n``` text" },
        ],
      },
      { title: "Code", scenes: [{ title: "Code", bodyMarkdown: "`````" }] },
      { title: "Second", scenes: [{ bodyMarkdown: "End" }] },
    ]);
  });

  it.each([
    ["- ```", "  ```"],
    ["1. ```", "   ```"],
    ["- ```", "\t```"],
    ["1. ```", "    ```"],
    ["1. ```", "     ```"],
    ["1. ```", "      ```"],
    ["* ~~~md", "  ~~~~"],
    ["+ ```", "```"],
  ])("リストの %s を「%s」で閉じた後の場面を分ける", (open, close) => {
    const body = `${open}\n   code\n   # Comment\n${close}`;
    const result = parseMarkdownSingle(`# C\n## S1\n${body}\n## S2\nEnd`);
    expect(result.chapters).toMatchObject([
      {
        title: "C",
        scenes: [
          { title: "S1", bodyMarkdown: body },
          { title: "S2", bodyMarkdown: "End" },
        ],
      },
    ]);
  });

  it("リストの途中でも行頭の # Comment で章を分ける", () => {
    const result = parseMarkdownSingle(
      "# C\n## S1\n- ```\n  code\n# Comment\n  ```\n## S2\nEnd",
    );
    expect(result.chapters).toMatchObject([
      { title: "C", scenes: [{ title: "S1", bodyMarkdown: "- ```\n  code" }] },
      {
        title: "Comment",
        scenes: [
          { title: "Comment", bodyMarkdown: "  ```" },
          { title: "S2", bodyMarkdown: "End" },
        ],
      },
    ]);
  });

  it.each([
    ["タブ", "- ```\n  One\n\t```", "```md\nTwo\n```"],
    ["深い閉じ", "- ```\n  One\n    ```", "```md\nTwo\n```"],
    ["行頭の閉じ", "- ```\n  One\n```", "```md\nTwo\n```"],
    ["閉じ忘れ", "- ```\n  One", "```md\nTwo\n```"],
    ["閉じ忘れと言語指定なし", "- ```\n  One", "```\nTwo\n```"],
    ["次の場面も閉じ忘れ", "- ```\n  One", "```\nTwo"],
    ["次の場面で字下げ", "- ```\n  One", "  ```\n  Two\n  ```"],
  ])("リストの%s: 次のコードのある場面を分ける", (_, first, second) => {
    const result = parseMarkdownSingle(
      `# C\n## S1\n${first}\n## S2\n${second}`,
    );
    expect(result.chapters).toMatchObject([
      {
        scenes: [
          { title: "S1", bodyMarkdown: first },
          { title: "S2", bodyMarkdown: second },
        ],
      },
    ]);
  });

  it("言語のないバッククォートだけなら出現順に開閉する", () => {
    const body = "```\nOne\n## Example\n```";
    const result = parseMarkdownSingle(`# C\n## S1\n${body}\n## S2\nTwo`);
    expect(result.chapters).toMatchObject([
      {
        scenes: [
          { title: "S1", bodyMarkdown: body },
          { title: "S2", bodyMarkdown: "Two" },
        ],
      },
    ]);
  });

  it.each([
    "Intro\n```\n# x\nCODE\n```\nEND",
    "Intro",
    "Intro\n~~~ 回想 ~~~",
    "Intro\n~~~md\nCODE",
  ])("囲みの判定によらず前書き %j を最初の場面に残す", (intro) => {
    const result = parseMarkdownSingle(`${intro}\n# C\n\n## S1\nB`);
    expect(result.chapters).toMatchObject([
      { title: "C", scenes: [{ title: "S1", bodyMarkdown: `${intro}\nB` }] },
    ]);
  });

  it.each([
    ["YAML のみ", yaml, "B"],
    ["キー直後の字下げ文", "---\na:\n  続きの文。\n---", "B"],
    ["YAML に続く前書き", `${yaml}\n前書き。`, "前書き。\nB"],
    ["区切り線", "---\n前書き。\n---", "---\n前書き。\n---\nB"],
    ["閉じなし", "---\ntitle: 題", "---\ntitle: 題\nB"],
    ["普通の文が混在", "---\na: b\n本文。\n---", "---\na: b\n本文。\n---\nB"],
    ["単独の字下げ", "---\n  本文。\n---", "---\n  本文。\n---\nB"],
    ["全角の名前", "---\n題: 値\n---", "---\n題: 値\n---\nB"],
    ["先頭以外", "序\n---\na: b\n---", "序\n---\na: b\n---\nB"],
    ["閉じの末尾に空白", "---\na: b\n--- ", "---\na: b\n--- \nB"],
  ])("%s: 先頭の YAML だけを除いて前書きを残す", (_, prefix, body) => {
    const result = parseMarkdownSingle(`${prefix}\n# C\n## S\nB`);
    expect(result.chapters).toMatchObject([
      { title: "C", scenes: [{ title: "S", bodyMarkdown: body }] },
    ]);
  });

  it("閉じがないままファイル末尾に達しても区切りとキーを残す", () => {
    const content = "---\ntitle: 題";
    expect(parseMarkdownSingle(content).chapters).toMatchObject([
      { scenes: [{ bodyMarkdown: content }] },
    ]);
  });

  it.each([
    "- A\n- B",
    "",
    "title: 題\n#注釈",
    "title: 題\n\n  字下げの文。",
    "title: 題\n場所: 東京",
  ])("区切り線の間が %j なら前書き全体を残す", (lines) => {
    const prefix = `---\n${lines}\n---`;
    const result = parseMarkdownSingle(`${prefix}\n# C\n本文`);
    expect(result.chapters).toMatchObject([
      { title: "C", scenes: [{ bodyMarkdown: `${prefix}\n本文` }] },
    ]);
  });

  it("YAML の値にある文中の記号でもファイル全体の囲みを無効にする", () => {
    const result = parseMarkdownSingle(
      "---\nexample: ```code```\n---\n# C\n## S1\n```\n## S2\n```",
    );
    expect(result.chapters).toMatchObject([
      {
        scenes: [
          { title: "S1", bodyMarkdown: "```" },
          { title: "S2", bodyMarkdown: "```" },
        ],
      },
    ]);
  });

  it("空の章と続く章の本文を分ける", () => {
    const result = parseMarkdownSingle("#  \nBODY\n# C\n## S1\nB");
    expect(result.chapters).toMatchObject([
      { title: "", scenes: [{ bodyMarkdown: "BODY" }] },
      { title: "C", scenes: [{ title: "S1", bodyMarkdown: "B" }] },
    ]);
  });

  it("CRCRLF でも章と本文を分ける", () => {
    const result = parseMarkdownSingle("# A\r\r\nFIRST\r\r\n# B\r\r\nSECOND");
    expect(result.chapters).toMatchObject([
      { title: "A", scenes: [{ bodyMarkdown: "FIRST" }] },
      { title: "B", scenes: [{ bodyMarkdown: "SECOND" }] },
    ]);
  });

  it("後続の章が空でも閉じ忘れを含む前書きの本文を残す", () => {
    const intro = "Intro\n```md\n\nCode";
    const result = parseMarkdownSingle(`${intro}\n# C`);
    expect(result.chapters).toMatchObject([
      { title: "C", scenes: [{ title: "C", bodyMarkdown: intro }] },
    ]);
  });

  it("本文の前後の空行だけを除き、全角字下げと段落間の空行を残す", () => {
    const body = "　第一段落。\n\n　第二段落。";
    const result = parseMarkdownSingle(`# C\n## S1\n\n\n${body}\n\n`);
    expect(result.chapters[0]?.scenes[0]?.bodyMarkdown).toBe(body);
  });

  it("場面にある空白だけの行と題名のない ## 行は従来どおり残す", () => {
    const body = "   \nBody\n## \nLine";
    const result = parseMarkdownSingle(`# C\n## S1\n${body}`);
    expect(result.chapters[0]?.scenes[0]?.bodyMarkdown).toBe(body);
  });

  it("空の H2 の章名は Untitled にして本文を残す", () => {
    const result = parseMarkdownSingle("##  \nBody\n## C\nEnd");
    expect(result.chapters).toMatchObject([
      {
        title: "Untitled",
        scenes: [{ title: "Untitled", bodyMarkdown: "Body" }],
      },
      { title: "C", scenes: [{ title: "C", bodyMarkdown: "End" }] },
    ]);
  });

  it("空の H1 だけでも既定名で本文を残す", () => {
    const result = parseMarkdownSingle("#  \nBody");
    expect(result.projectTitle).toBe("Imported Project");
    expect(result.chapters).toMatchObject([
      {
        title: "Untitled",
        scenes: [{ title: "Untitled", bodyMarkdown: "Body" }],
      },
    ]);
  });

  it("最初の章より前で閉じ忘れても、後続の章と場面を分ける", () => {
    const result = parseMarkdownSingle(
      "```md\nIntro\n# C1\n## S1\nOne\n## S2\nTwo\n# C2\n## S3\nThree",
    );
    expect(result.chapters).toMatchObject([
      { title: "C1", scenes: [{ title: "S1" }, { title: "S2" }] },
      { title: "C2", scenes: [{ title: "S3" }] },
    ]);
  });

  it("小説では言語指定のない ~~~ は区切り線なので、間の見出しでも場面を分ける", () => {
    const result = parseMarkdownSingle("# C\n## S1\nOne\n~~~\n## S2\nTwo\n~~~");
    expect(result.chapters).toMatchObject([
      {
        scenes: [
          { title: "S1", bodyMarkdown: "One\n~~~" },
          { title: "S2", bodyMarkdown: "Two\n~~~" },
        ],
      },
    ]);
  });

  it("閉じ忘れに続く別種の囲みの中でも章を分ける", () => {
    const body = "```\nOne\n~~~md\n# Comment\n~~~";
    const result = parseMarkdownSingle(`# C\n## S1\n${body}\n## S2\nEnd`);
    expect(result.chapters).toMatchObject([
      {
        title: "C",
        scenes: [{ title: "S1", bodyMarkdown: "```\nOne\n~~~md" }],
      },
      {
        title: "Comment",
        scenes: [
          { title: "Comment", bodyMarkdown: "~~~" },
          { title: "S2", bodyMarkdown: "End" },
        ],
      },
    ]);
  });

  it.each(["```js", "``` js"])(
    "囲みの途中に同じ記号の %s があれば全ての見出しで分ける",
    (open) => {
      const second = `${open}\n# x\n${open.slice(0, 3)}`;
      const first = `${open.slice(0, 3)}sh\nOne`;
      const result = parseMarkdownSingle(
        `# C\n## S1\n${first}\n## S2\n${second}`,
      );
      expect(result.chapters).toMatchObject([
        {
          title: "C",
          scenes: [
            { title: "S1", bodyMarkdown: first },
            { title: "S2", bodyMarkdown: open },
          ],
        },
        {
          title: "x",
          scenes: [{ title: "x", bodyMarkdown: open.slice(0, 3) }],
        },
      ]);
    },
  );

  it("フェンス・リスト・空見出し・改行の全行が題名と本文に過不足なく残る", () => {
    // 除くのはこの一覧の見出し記号と区切り空白、各入力で指定した前後の空行だけ。
    const headings = [
      "# C",
      "## S1",
      "## S2",
      "#  ",
      "##  ",
      "## T",
      "### C",
      "#### S",
      "# D",
      "# Code",
      "# Inner",
      "# 章\u2028",
      "# 章\u2029",
      "## S1\u2028",
      "# T",
      "## C",
      "### S",
    ];
    const sources: {
      source: string;
      blanks?: number[];
      synthetic?: string[];
    }[] = [
      ...continuedLists.map(([, first]) => ({
        source: `# C\n## S1\n${first}\n## S2\n${nextBlock}`,
      })),
      {
        source: `# C\n## S1\n${continuedLists[0][1]}\n# D\n## S2\n~~~md\n# Inner\n~~~`,
        synthetic: ["Inner"],
      },
      { source: "# 章\u2028\nBODY", synthetic: ["章"] },
      { source: "# 章\u2029\nBODY", synthetic: ["章"] },
      { source: "# C\n## S1\u2028\nOne\n## S2\nTwo" },
      { source: emptyAfterTitle },
      { source: "Intro\n```\n# x\nCODE\n```\n# C\n## S1\nB" },
      { source: "##  \r\nBODY\r\n## S2\r\nEND", synthetic: ["Untitled", "S2"] },
      {
        source: "#  \nBODY\n# C\n## S1\n~~~\n## S2\n~~~\nEND",
        synthetic: [""],
      },
      {
        source: "# C\n## S1\n- ```\n  CODE\n\t```\n## S2\nEND".replaceAll(
          "\n",
          "\r\r\n",
        ),
      },
      {
        source: "# C\n## S1\n1. ```\n   CODE\n## S2\n```md\n# Code\n```\nEND",
        synthetic: ["Code"],
      },
      {
        source: "# C\n## S1\n````\nOne\n```md\n# Inner\n```\nEND",
        synthetic: ["Inner"],
      },
      {
        source: "# C\n## S1\n\n　朝。\n\n## S2\n\n　夜。\n",
        blanks: [3, 5, 7, 9],
      },
      {
        source:
          "# C\r\n## S1\r\n- ~~~md\r\n  # x  \r\n  ~~~\r\n## S2\r\n　夜。  \r\n\r\n　終。",
      },
      { source: "## T\nPRE\n## T2\n### C\n#### S\nB\n```sh\n# x\n```" },
    ];
    for (const { source, blanks = [], synthetic = [] } of sources) {
      const { projectTitle, chapters } = parseMarkdownSingle(source);
      const imported = chapters.flatMap((chapter) => [
        chapter.title,
        ...chapter.scenes.flatMap((scene) => [
          scene.title,
          ...(scene.bodyMarkdown ?? "").split("\n"),
        ]),
      ]);
      if (projectTitle !== "Imported Project") imported.push(projectTitle);
      const expected = source.split(/\r*\n/).flatMap((line, i) => {
        if (blanks.includes(i + 1)) return [];
        if (source === emptyAfterTitle && line === "#  ") return line;
        if (line === "##  ") return "Untitled";
        return headings.includes(line)
          ? line.replace(/^#+ +/, "").trimEnd()
          : line;
      });
      // 章直下の本文用に自動生成する場面名も数え、同じ行の余分な複製を検出する。
      expect(imported.sort(), source).toEqual(
        [...expected, ...synthetic].sort(),
      );
    }
  });

  it("rescues H2-direct content as a synthetic scene named after the chapter", () => {
    // H1+H2+H3 mixed → chapterLevel=2, sceneLevel=3, skipTitle=true.
    // Content under ## that appears before any ### used to be silently dropped.
    const md = `# Title

## 概要

hohohohoho
yoyouy
uiuiui

Body paragraph.

## 詳細

### サブセクション

Detail body.
`;
    const result = parseMarkdownSingle(md);
    expect(result.projectTitle).toBe("Title");
    expect(result.chapters.map((c) => c.title)).toEqual(["概要", "詳細"]);
    // 概要 chapter has no ### but its body must survive as a synthetic scene.
    const gaiyou = result.chapters[0]!;
    expect(gaiyou.scenes).toHaveLength(1);
    expect(gaiyou.scenes[0]?.title).toBe("概要");
    expect(gaiyou.scenes[0]?.bodyMarkdown).toContain("hohohohoho");
    expect(gaiyou.scenes[0]?.bodyMarkdown).toContain("Body paragraph.");
    // 詳細 chapter has a ### sub — that subsection owns its body.
    const shousai = result.chapters[1]!;
    expect(shousai.scenes.map((s) => s.title)).toEqual(["サブセクション"]);
    expect(shousai.scenes[0]?.bodyMarkdown).toContain("Detail body.");
  });

  it("rescues a chapter with no scene-level heading at all (H1+H2+H3 mixed)", () => {
    // headingLevels = [1, 2, 3] → chapterLevel=2, sceneLevel=3, skipTitle=true
    // 参考資料 has no ### so its content would have been dropped.
    const md = `# Title

## 参考資料

- one
- two

## 別章

### サブ

Sub body.
`;
    const result = parseMarkdownSingle(md);
    const chap = result.chapters.find((c) => c.title === "参考資料")!;
    expect(chap).toBeDefined();
    expect(chap.scenes).toHaveLength(1);
    expect(chap.scenes[0]?.bodyMarkdown).toContain("- one");
  });
});

describe("parseMarkdownMulti", () => {
  it("builds recursive folder tree from paths", () => {
    const result = parseMarkdownMulti([
      { relPath: "act1/scene1.md", content: "# Scene 1\n\nBody 1" },
      { relPath: "act1/scene2.md", content: "# Scene 2\n\nBody 2" },
      { relPath: "act2/scene3.md", content: "# Scene 3\n\nBody 3" },
    ]);

    expect(countFoldersInTree(result.tree)).toBe(2);
    expect(countScenesInTree(result.tree)).toBe(3);
    const act1 = result.tree.find(
      (n) => n.kind === "folder" && n.title === "act1",
    );
    expect(act1?.kind).toBe("folder");
    if (act1?.kind === "folder") {
      expect(act1.children).toHaveLength(2);
    }
  });

  it.each(["#  ", "# "])(
    "空の「%s」は除き、既定名と次の本文を残す",
    (empty) => {
      const result = parseMarkdownMulti([
        { relPath: "01-First.md", content: `${empty}\nBody` },
      ]);
      expect(result.projectTitle).toBe("First");
      expect(result.tree).toMatchObject([
        { title: "First", bodyMarkdown: "Body" },
      ]);
    },
  );

  it("リストに字下げした閉じがあれば、前の対の中の最初の H1 を題名にする", () => {
    const rest = "1. ```md\n    ```\n# Comment\n# Title\nEnd";
    const result = parseMarkdownMulti([
      { relPath: "scene.md", content: "```\n# Inside\n```\n" + rest },
    ]);
    expect(result.projectTitle).toBe("Inside");
    expect(result.tree).toMatchObject([
      { title: "Inside", bodyMarkdown: "```\n```\n" + rest },
    ]);
  });

  it("閉じ忘れの後の H1 も題名に使う", () => {
    const result = parseMarkdownMulti([
      { relPath: "First.md", content: "```sh\n# Title\nBody" },
    ]);
    expect(result.projectTitle).toBe("Title");
    expect(result.tree).toMatchObject([
      { title: "Title", bodyMarkdown: "```sh\nBody" },
    ]);
  });

  it("末尾の閉じ忘れで先頭の対も無効になるのは、そのファイルだけ", () => {
    const code = "```\n# Inside\n```";
    const content = `${code}\n# Outside\nBody`;
    const result = parseMarkdownMulti([
      { relPath: "a.md", content: content + "\n```md" },
      { relPath: "b.md", content },
    ]);
    expect(result.projectTitle).toBe("Inside");
    expect(result.tree).toMatchObject([
      { title: "Inside", bodyMarkdown: "```\n```\n# Outside\nBody\n```md" },
      { title: "Outside", bodyMarkdown: `${code}\nBody` },
    ]);
  });

  it("ファイルごとにフェンス外の最初の H1 だけを題名として取り除く", () => {
    const code = "``` sh\n# Comment\n```";
    const result = parseMarkdownMulti([
      { relPath: "01-First.md", content: "```sh\n# Comment\n```" },
      {
        relPath: "02-Second.md",
        content: `${code}\n# Title\nBody\n# Later`.replaceAll("\n", "\r\n"),
      },
    ]);
    expect(result.projectTitle).toBe("Title");
    expect(result.tree).toMatchObject([
      { title: "First", bodyMarkdown: "```sh\n# Comment\n```" },
      { title: "Title", bodyMarkdown: `${code}\nBody\n# Later` },
    ]);
  });

  it("フォルダと ZIP では各ファイルの YAML も前書きも本文に残す", () => {
    const files = {
      "a.md": `${yaml}\n前書き。\n# 題名\n本文`.replaceAll("\n", "\r\n"),
      "b.md": "---\n前書き。\n---\n# 次\n本文",
    };
    for (const result of parseFolderAndZip(files)) {
      expect(result.projectTitle).toBe("題名");
      expect(result.tree).toMatchObject([
        { title: "題名", bodyMarkdown: `${yaml}\n前書き。\n本文` },
        { title: "次", bodyMarkdown: "---\n前書き。\n---\n本文" },
      ]);
    }
  });

  it("フォルダと ZIP で H1 を除いた本文の全角字下げと行末の半角空白を残す", () => {
    const body = "　第一段落。  \n\n　第二段落。  ";
    const content = `# 場面\n\n${body}\n\n`;
    const expected = [{ title: "場面", bodyMarkdown: body }];
    const folder = parseMarkdownMulti([{ relPath: "scene.md", content }]);
    const zip = parseMarkdownZip(makeZip({ "scene.md": content }));
    expect(folder.tree).toMatchObject(expected);
    expect(zip.tree).toMatchObject(expected);
  });

  it("parses markdown zip", () => {
    const zip = makeZip({
      "chapter1/ep1.md": "# Episode 1\n\nText",
      "chapter1/ep2.md": "# Episode 2\n\nMore",
    });
    const result = parseMarkdownZip(zip);
    expect(countScenesInTree(result.tree)).toBe(2);
  });

  it("rejects over-deep paths before building a recursive ZIP tree", () => {
    const deepPath = `${"folder/".repeat(MAX_IMPORT_FOLDER_DEPTH)}scene.md`;
    const zip = makeZip({ [deepPath]: "# Scene\n\nText" });

    expect(() => parseMarkdownZip(zip)).toThrow(/階層/);
    expect(() =>
      parseMarkdownMulti([{ relPath: deepPath, content: "# Scene\n\nText" }]),
    ).toThrow(/階層/);
  });
});

describe("parseMarkdownSingle ↔ generateExport round-trip (synthetic-echo)", () => {
  // `## chapter\n\nbody` のように chapter 直下に body しかない入力は、parser が
  // 本文救済のため chapter と同名 synthetic scene を作る (markdownParser.ts:71)。
  // 既定 export (folderHeading=true, sceneTitle="heading") でそのまま流すと
  // `## chapter\n### chapter\nbody` と見出しが重複していた。重複は exportEngine
  // 側で抑制する (bug #2 fix)。
  function asTreeNode(
    id: string,
    nodeType: "folder" | "scene",
    title: string,
    parentId: string | null,
    sortOrder = "a0",
  ): TreeNodeData {
    return {
      id,
      projectId: "p1",
      parentId,
      nodeType,
      title,
      synopsis: null,

      intent: null,
      sortOrder,
      status: null,
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount: 0,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    };
  }

  it("`## 概要\\n\\nbody` → export では `### 概要` の echo が出ない", () => {
    const md = "## 概要\n\nbody\n";
    const parsed = parseMarkdownSingle(md);
    const chapter = parsed.chapters[0]!;
    const synth = chapter.scenes[0]!;
    expect(synth.title).toBe(chapter.title); // synthetic-echo の前提を確認

    const folder = asTreeNode(chapter.id, "folder", chapter.title, null);
    const scene = asTreeNode(synth.id, "scene", synth.title, chapter.id);

    const out = generateExport({
      nodes: [folder, scene],
      contentMap: {
        [scene.id]: JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: synth.bodyMarkdown ?? "" }],
            },
          ],
        }),
      },
      checkedIds: new Set([scene.id]),
      settings: {
        ...DEFAULT_EXPORT_SETTINGS,
        format: "markdown",
        folderHeading: true,
        sceneTitle: "heading",
      },
    });

    expect(out).toContain("# 概要"); // chapter heading は出る (depth 0)
    expect(out).not.toContain("## 概要"); // synthetic echo (folderDepth 1) は抑制
    expect(out).toContain("body");
  });
});

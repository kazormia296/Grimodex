import { assert, it } from "vitest";
import master from "./markdownFenceMatrix.master.fixture.json";
import { parseMarkdownSingle } from "./markdownParser";

const markers = [
  ["```", "fence"],
  ["```sh", "fence"],
  ["~~~md", "ambiguous"],
  ["~~~", "text"],
  ["~~~ 回想", "text"],
  ["~~~回想", "text"],
  ["~~~ 回想 ~~~", "text"],
  ["回想 ~~~", "text"],
] as const;
const yaml = "---\ntitle: T\ntags:\n  - A\n- B\n\n---\n";
const rule = "---\n前書き。\n---\n";
const unclosed = "---\ntitle: T\n";
const preambles = [
  ["なし", "", ""],
  ["YAML", yaml, ""],
  ["YAML と前書き", yaml + "前書き。\n", "前書き。\n"],
  ["区切り線", rule, rule],
  ["閉じなし", unclosed, unclosed],
] as const;
const full = process.env.GRIMODEX_FULL_FENCE_MATRIX === "1";
const indents = full ? [0, 1, 2, 3, 4] : [0, 1, 4];
const closes = full ? [null, ...indents, 5, 6] : [null, ...indents];
const positions = ["before", "inside", "after"];
const prefixes = ["", "- item\n続き\n", "-    item\n", "-\n", "-   \n"];
const neighbors = ["", "```js\n## Before\n```"].flatMap((before) =>
  [
    "",
    "```\n## After\n```",
    "```js\n## After\n```",
    "~~~md\n## After\n~~~",
  ].map((after) => ({ before, after })),
);

function* blocks(marker: string, kind: string) {
  const delimiter = kind === "fence" ? "```" : "~~~";
  const prefixed = kind === "text" ? "text" : "ambiguous";
  for (const indent of indents) {
    const spaces = " ".repeat(indent);
    const line = spaces + marker;
    const starts = [
      ...prefixes.map((prefix) => ({
        start: prefix + line,
        kind,
        aligned: "code",
      })),
      { start: `- item\n${line}`, kind, aligned: "  code" },
      { start: `1. item\n${line}`, kind, aligned: "   code" },
      {
        start: `${spaces}- ${marker}`,
        kind: prefixed,
        aligned: spaces + "  code",
      },
      ...["1.    ", "1. ", "> "].map((prefix) => ({
        start: spaces + prefix + marker,
        kind: prefixed,
        aligned: "code",
      })),
    ];
    if (marker === "```") {
      starts.push({
        start: spaces + "文中の ```例``` です。",
        kind: "ambiguous",
        aligned: "code",
      });
    }
    for (const { start, kind: opening, aligned } of starts) {
      for (const close of closes) {
        const end = close === null ? "" : " ".repeat(close) + delimiter;
        const pair = opening === "fence" && indent === 0 && close === 0;
        for (const code of new Set(["code", spaces + "code", aligned])) {
          yield { start, code, end, pair, clear: pair || opening === "text" };
        }
      }
    }
  }
}

function* cases(marker: string, kind: string, position: string) {
  for (const { start, code, end, pair, clear } of blocks(marker, kind)) {
    for (const depth of [1, 2, 3, 4]) {
      const inner = "#".repeat(depth) + " S2";
      const block = [
        position === "before" && inner,
        start,
        code,
        position === "inside" && inner,
        end,
        position === "after" && inner,
      ];
      for (const { before, after } of neighbors) {
        const source = [
          "# C",
          "## S1",
          "One",
          before,
          ...block,
          "Two",
          after,
          "## S3",
          "End",
        ]
          .filter(Boolean)
          .join("\n");
        // 前後の対も一緒に有効・無効になる。入力を組み立てた位置から除外行を決める。
        const hidden =
          clear && !after.startsWith("~~~")
            ? [
                "## Before",
                "## After",
                ...(pair && position === "inside" ? [inner] : []),
              ]
            : [];
        yield { source, inner, hidden };
      }
    }
  }
}

const groups = markers.flatMap(([marker, kind], i) =>
  positions.flatMap((position, j) => {
    // 通常は記号と位置ごとに先頭を一形ずつ割り当て、全件時だけ五形を掛け合わせる。
    const variants = full
      ? preambles
      : [preambles[(i + j) % preambles.length]!];
    return variants.map(([name, prefix, retained]) => ({
      name,
      prefix,
      retained,
      marker,
      kind,
      position,
    }));
  }),
);

it.each(groups)(
  "$marker・先頭 $name・見出し $position の総当たり: master と同じ階層で全行を一度ずつ残す",
  ({ marker, kind, prefix, retained, position }) => {
    for (const { source, inner, hidden } of cases(marker, kind, position)) {
      const input = prefix + source;
      const { projectTitle, chapters } = parseMarkdownSingle(input);
      // 199626d53 の実出力を、囲み内の見出し記号を外した後の見出し列ごとに集約。
      const key = source
        .split("\n")
        .filter((line) => line.startsWith("#") && !hidden.includes(line))
        .join(" / ");
      const hierarchy = [
        projectTitle,
        ...chapters.map((c) => [c.title, ...c.scenes.map((s) => s.title)]),
      ];
      assert.deepEqual(hierarchy, master[key as keyof typeof master], input);

      // 章直下の本文用に生成された同名の場面だけは入力行を持たない。
      const heading = (title: string) =>
        title === "C" ? "# C" : title === "S2" ? inner : `## ${title}`;
      const restored =
        projectTitle === "Imported Project" ? [] : [heading(projectTitle)];
      for (const chapter of chapters) {
        restored.push(heading(chapter.title));
        for (const scene of chapter.scenes) {
          if (scene.title !== chapter.title)
            restored.push(heading(scene.title));
          if (scene.bodyMarkdown) restored.push(scene.bodyMarkdown);
        }
      }
      // 前書きは最初の場面の先頭へ移り、YAML だけが除かれる。
      const expected = source.replace("\nOne", `\n${retained}One`);
      assert.strictEqual(restored.join("\n"), expected, input);
    }
  },
  30_000,
);

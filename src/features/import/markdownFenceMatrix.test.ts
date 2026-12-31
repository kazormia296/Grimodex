import { expect, it } from "vitest";
import { parseMarkdownSingle } from "./markdownParser";

const indents = [0, 1, 2, 3, 4];
const closes = [null, ...indents, 5, 6];
const positions = ["before", "inside", "after"];
// 前後の対にも見出しを入れ、途中からの拾い直し・途中までの除外を検出する。
const neighbors = ["", "```js\n## Before\n```"].flatMap((before) =>
  [
    "",
    "```\n## After\n```",
    "```js\n## After\n```",
    "~~~md\n## After\n~~~",
  ].map((after) => ({ before, after })),
);

// base はリスト本文の開始桁。0 は通常の段落、null は囲みにならない深い字下げ。
function* openings(marker: string) {
  for (const indent of indents) {
    const spaces = " ".repeat(indent);
    yield { start: spaces + marker, indent, base: indent <= 3 ? 0 : null };
    yield {
      start: `${spaces}- ${marker}`,
      indent,
      base: indent <= 3 ? indent + 2 : null,
    };
    yield {
      start: `- item\n${spaces}${marker}`,
      indent,
      base: indent < 2 ? 0 : 2,
    };
    yield {
      start: `1. item\n${spaces}${marker}`,
      indent,
      base: indent < 3 ? 0 : 3,
    };
  }
}

function* cases(marker: string) {
  const decoration = marker === "~~~" || marker === "~~~ 回想 ~~~";
  for (const { start, indent, base } of openings(marker)) {
    for (const close of closes) {
      const end = close === null ? "" : " ".repeat(close) + marker.slice(0, 3);
      for (const codeIndent of new Set([indent, 0, base ?? 0])) {
        for (const position of positions) {
          const inside = position === "inside";
          const lines = [
            position === "before" && "## S2",
            start,
            " ".repeat(codeIndent) + "code",
            inside && "## S2",
            end,
            position === "after" && "## S2",
          ];
          // 入力の作り方から対の有無を決める。深い本文の後に裸の ``` だけが
          // 行頭に残る場合は、余った 1 本になる。
          const clear =
            decoration ||
            (base === null
              ? !marker.startsWith("`") || close === null || close > 3
              : close !== null &&
                close >= base &&
                close <= base + 3 &&
                (base === 0 || (codeIndent >= base && !inside)));
          const enclosed = !decoration && base === 0 && inside;
          yield { block: lines.filter(Boolean).join("\n"), clear, enclosed };
        }
      }
    }
  }
}

it.each(["```", "```sh", "~~~md", "~~~", "~~~ 回想 ~~~"])(
  "%s の総当たり: 全行を復元でき、全て明確な対のときだけ内側の見出しを除く",
  (marker) => {
    for (const { block, clear, enclosed } of cases(marker)) {
      for (const { before, after } of neighbors) {
        const source = [
          "# C\n## S1\nOne",
          before,
          block,
          "Two",
          after,
          "## S3\nEnd",
        ]
          .filter(Boolean)
          .join("\n");
        const { chapters } = parseMarkdownSingle(source);
        const restored = chapters.flatMap((chapter) => [
          `# ${chapter.title}`,
          ...chapter.scenes.flatMap((scene) => [
            `## ${scene.title}`,
            scene.bodyMarkdown,
          ]),
        ]);
        expect(restored.join("\n"), source).toBe(source);

        // 199626d53 の見出し判定。この入力は H1 が章、H2 が場面に固定。
        const master = source.split("\n").flatMap((line) => {
          const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
          return match ? [match[2]!.trim()] : [];
        });
        const hidden = clear
          ? ["Before", "After", ...(enclosed ? ["S2"] : [])]
          : [];
        const actual = chapters.flatMap((c) => [
          c.title,
          ...c.scenes.map((s) => s.title),
        ]);
        expect(actual, source).toEqual(
          master.filter((t) => !hidden.includes(t)),
        );
      }
    }
  },
);

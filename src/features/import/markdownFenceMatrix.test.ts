import { expect, it } from "vitest";
import { parseMarkdownSingle } from "./markdownParser";

const contexts = ["", "- ", "- item\n", "1. item\n"];
const indents = [0, 1, 2, 3, 4];
const closes = [null, ...indents, 5, 6];
const positions = ["before", "inside", "after"];
const following = ["", "```js\nJS\n```", "~~~md\nMD\n~~~"];

function* openings() {
  for (const open of ["```", "```sh", "~~~", "~~~md"]) {
    for (const context of contexts) {
      for (const indent of indents) {
        const spaces = " ".repeat(indent);
        const start =
          context === "- " ? `${spaces}- ${open}` : context + spaces + open;
        const topLevel =
          indent <= 3 &&
          (context === "" ||
            (context === "- item\n" && indent < 2) ||
            (context === "1. item\n" && indent < 3));
        yield { start, spaces, open, topLevel };
      }
    }
  }
}

function* cases() {
  for (const { start, spaces, open, topLevel } of openings()) {
    for (const close of closes) {
      const paired = topLevel && open !== "~~~" && close !== null && close <= 3;
      for (const position of positions) {
        for (const next of following) {
          const lines = [
            "# C",
            "## S1",
            "One",
            position === "before" && "## S2",
            start,
            `${spaces}code`,
            position === "inside" && "## S2",
            close !== null && " ".repeat(close) + open.slice(0, 3),
            position === "after" && "## S2",
            "Two",
            next,
            "## S3",
            "End",
          ];
          const source = lines.filter(Boolean).join("\n");
          yield { source, hidden: paired && position === "inside" };
        }
      }
    }
  }
}

it("囲みと見出しの総当たり: 明確な対の内側だけを本文に戻し、全行を順に残す", () => {
  // 199626d53 の全組合せは C / S1 / S2 / S3 の3場面で、題名を戻すと原文と一致。
  for (const { source, hidden } of cases()) {
    const { chapters } = parseMarkdownSingle(source);
    const restored = chapters.flatMap((chapter) => [
      `# ${chapter.title}`,
      ...chapter.scenes.flatMap((scene) => [
        `## ${scene.title}`,
        scene.bodyMarkdown,
      ]),
    ]);
    expect(restored.join("\n"), source).toBe(source);
    const titles = chapters.flatMap((c) => c.scenes.map((s) => s.title));
    expect(titles, source).toEqual(hidden ? ["S1", "S3"] : ["S1", "S2", "S3"]);
  }
});

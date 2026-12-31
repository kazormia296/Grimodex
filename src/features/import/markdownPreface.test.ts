import { expect, it } from "vitest";
import {
  parseMarkdownMulti,
  parseMarkdownSingle,
  type MarkdownParseResult,
} from "./markdownParser";

function samples() {
  let seed = 20261224;
  function pick<T>(values: T[]) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return values[Math.floor((seed / 2 ** 32) * values.length)]!;
  }
  return Array.from({ length: 512 }, (_, i) => {
    const lines = Array.from({ length: 4 + (i % 12) }, (_, j) =>
      pick([
        ...[1, 2, 3, 4, 5, 6].map((n) => `${"#".repeat(n)} 見出し${j}`),
        `本文${j}`,
        `  字下げ${j}  `,
        `<!-- 注${j} -->`,
        `<b>序文${j}</b>`,
        "\u200b",
        "\t",
        "",
      ]),
    );
    if (i % 5 === 0) lines.unshift("```", "# 囲み", "```");
    if (i % 3 === 0) lines.unshift("---", "title: 題", "---");
    return lines.join(pick(["\n", "\r\n", "\r\r\n"]));
  });
}

// 見出しの段を推測せず、取り込まれた章・場面の固有名から元の位置を引く。
// 判定：最初の章または場面の見出しより前にあって、どの見出しにも属さない文が、最初の場面に入った時だけ true。
// 場面見出しの下に置かれた文は、その場面に入るのが書いたとおりなので対象外（false）。
function startsWithPreface(text: string, { chapters }: MarkdownParseResult) {
  const chapter = chapters.find(({ title }) => title !== "Untitled");
  const scene = chapters[0]?.scenes[0];
  if (!chapter || !scene) return false;
  const firstLine = scene.bodyMarkdown
    ?.split("\n")
    .find((line) => /[^\s\u200b]/.test(line));
  if (!firstLine) return false;
  const lines = text.split(/\r*\n/);
  const boundary = lines.findIndex(
    (line) =>
      line.endsWith(` ${chapter.title}`) || line.endsWith(` ${scene.title}`),
  );
  const start = lines.indexOf(firstLine);
  return start >= 0 && start < boundary;
}

// ec059ed11 の markdownParser.ts で同じ入力を処理した結果を固定する。
async function fingerprint(results: MarkdownParseResult[]) {
  const json = JSON.stringify(results, (key, value) =>
    key === "id" || key === "prefaceLines" ? undefined : value,
  );
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(json),
  );
  return Array.from(new Uint8Array(hash), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

const inputs = samples();

it("単一ファイルの取り込み結果を保ち、最初の場面に入った前書きだけを知らせる", async () => {
  const results = inputs.map(parseMarkdownSingle);
  expect(await fingerprint(results)).toBe(
    "73cc364f8d47786bb111ad8088067dec1fb69a3f2ab76e3552d0ae9329bb93cb",
  );
  results.forEach((result, i) => {
    const text = inputs[i]!;
    expect(result.prefaceLines !== undefined, text).toBe(
      startsWithPreface(text, result),
    );
  });
});

it("複数ファイルの取り込み結果を保ち、章見出しのないツリーでは知らせない", async () => {
  const files = inputs.map((content, i) => [
    { relPath: "part/10.md", content },
    { relPath: "part/2.md", content: inputs[(i + 1) % inputs.length]! },
  ]);
  const results = files.map(parseMarkdownMulti);
  expect(await fingerprint(results)).toBe(
    "6b2eb9baa297389aab052b5df9dbdc6e6a5d7c86f385fd1c5f87195bdef1321e",
  );
  for (const result of results) expect(result.prefaceLines).toBeUndefined();
});

it("知らせの抜粋は、行をまたぐ開始タグを次の「>」まで除く", () => {
  expect(
    parseMarkdownSingle('<div\n  class="x">序文</div>\n# 章\n本文')
      .prefaceLines,
  ).toEqual(["序文"]);
});

it("知らせの抜粋は、閉じない開始タグを前書きに「>」が無ければ行末まで除く", () => {
  expect(parseMarkdownSingle("<div\n本文\n# 章\n本文2").prefaceLines).toEqual([
    "本文",
  ]);
});

it("知らせの抜粋は、「<」の直後が英字でも「/」でもない文字は残す", () => {
  expect(parseMarkdownSingle("1 < 2\n# 章\n本文").prefaceLines).toEqual([
    "1 < 2",
  ]);
});

it("知らせの抜粋は、タグの途中で始まる複数行コメントの後の本文を落とさない", () => {
  expect(
    parseMarkdownSingle(
      "a<b の場合 <!-- 要確認\n後で直す -->\n本文です\n# 章\n本文",
    ).prefaceLines,
  ).toEqual(["a<b の場合", "本文です"]);
  expect(
    parseMarkdownSingle("<p <!--\nメモ -->\n序文\n# 章\n本文").prefaceLines,
  ).toEqual(["序文"]);
});

it("知らせの抜粋は、行の途中の「<」を地の文として残し、後の行の「>」で本文を落とさない", () => {
  expect(
    parseMarkdownSingle("a<b の場合\n本文\n1 > 0\n# 章\n本文").prefaceLines,
  ).toEqual(["a<b の場合", "本文"]);
});

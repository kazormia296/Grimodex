// @vitest-environment happy-dom
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { decodeText, readAiImportSource } from "./aiImportSource";

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
// 「設定」「メモ」 in Shift_JIS.
const SJIS = new Uint8Array([0x90, 0xdd, 0x92, 0xe8]);

function file(path: string, body: string | Uint8Array): File {
  const made = new File([body as BlobPart], path.split("/").at(-1)!);
  Object.defineProperty(made, "webkitRelativePath", {
    value: path.includes("/") ? path : "",
  });
  return made;
}

describe("decodeText", () => {
  it("UTF-8 を先に、だめなら Shift_JIS を厳密に試し、どちらでもなければ読まない", () => {
    expect(decodeText(utf8("\ufeff日本語"))).toEqual({
      text: "日本語",
      encoding: "utf-8",
    });
    expect(decodeText(SJIS)).toEqual({ text: "設定", encoding: "shift_jis" });
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x42, 0x30]))).toEqual({
      text: "あ",
      encoding: "utf-16",
    });
    expect(decodeText(new Uint8Array([0x81, 0xff, 0xff]))).toBeNull();
    expect(decodeText(new Uint8Array([0x41, 0x00, 0x42]))).toBeNull();
  });

  it.each([
    ["第1話.txt", [0x91, 0xe6, 0x31, 0x98, 0x62, 0x2e, 0x74, 0x78, 0x74]],
    ["1,剣", [0x31, 0x2c, 0x8c, 0x95]],
    ["設定v2", [0x90, 0xdd, 0x92, 0xe8, 0x76, 0x32]],
  ])("かなの無い短い日本語 %s を、欧文と取り違えない", (text, bytes) => {
    expect(decodeText(new Uint8Array(bytes))).toEqual({
      text,
      encoding: "shift_jis",
    });
  });

  it("英語の古い文字コードを、漢字に化けさせない", () => {
    const bytes = (text: string): Uint8Array =>
      Uint8Array.from(text, (char) => {
        const byte = { "’": 0x92, "—": 0x97, "“": 0x93, "”": 0x94 }[char];
        return byte ?? char.charCodeAt(0);
      });
    for (const text of [
      "It’s late. I don’t know, and she’s gone.",
      "“I’m here,” she said. wait—no",
      "Résumé of the café: naïve",
      "Résumé",
    ]) {
      expect(decodeText(bytes(text))).toEqual({
        text,
        encoding: "windows-1252",
      });
    }
  });
});

describe("readAiImportSource", () => {
  it("フォルダの共通の親を作品名の候補にし、話数の順に並べ、読まないファイルを理由つきで返す", async () => {
    const source = await readAiImportSource([
      file("作品/本文/第十章.txt", "十"),
      file("作品/本文/第二章.txt", "二"),
      file("作品/本文/第10話.txt", "a"),
      file("作品/本文/第2話.txt", "b"),
      file("作品/表紙.png", "x"),
      file("作品/空.txt", " \n"),
      file("作品/.DS_Store", "x"),
    ]);
    expect(source.suggestedTitle).toBe("作品");
    const paths = source.files.map(({ path }) => path);
    expect(paths.indexOf("本文/第2話.txt")).toBeLessThan(
      paths.indexOf("本文/第10話.txt"),
    );
    expect(paths.indexOf("本文/第二章.txt")).toBeLessThan(
      paths.indexOf("本文/第十章.txt"),
    );
    expect(source.skipped).toEqual([
      { path: "作品/表紙.png", reason: "unsupported" },
      { path: "作品/空.txt", reason: "empty" },
    ]);
  });

  it("字下げと空行を変えない", async () => {
    const source = await readAiImportSource([
      file("本文.txt", "　朝。\r\n\r\n　夜。  \r\n"),
    ]);
    expect(source.files[0]!.lines).toEqual(["　朝。", "", "　夜。  "]);
  });

  it("ZIP の Shift_JIS のファイル名を読む", async () => {
    const name = String.fromCharCode(...SJIS);
    const zip = zipSync({ "A.txt": utf8("本文") });
    // Rename in place: fflate itself would flag a non-ASCII name as UTF-8.
    const renamed = zipSync({ "ABCD.txt": utf8("本文") });
    for (let at = 0; at < renamed.length - 4; at += 1) {
      if (String.fromCharCode(...renamed.slice(at, at + 4)) === "ABCD") {
        renamed.set(
          [...name].map((c) => c.charCodeAt(0)),
          at,
        );
      }
    }
    expect(
      (await readAiImportSource([file("x.zip", renamed)])).files[0]!.path,
    ).toBe("設定.txt");
    const dotted = zipSync({ "./a.txt": utf8("a"), "b.txt": utf8("b") });
    expect(
      (await readAiImportSource([file("x.zip", dotted)])).files.map(
        ({ path }) => path,
      ),
    ).toEqual(["a.txt", "b.txt"]);
    const source = await readAiImportSource([file("作品.zip", zip)]);
    expect(source.suggestedTitle).toBe("作品");
  });

  it("HTML は見える文字だけにし、script を実行せず、ルビの読みを残す", async () => {
    const source = await readAiImportSource([
      file(
        "a.html",
        "<html><head><title>題</title></head><body><h1>第一章</h1>" +
          "<script>globalThis.hacked = true</script>" +
          "<p>　<ruby>神崎<rp>(</rp><rt>かんざき</rt><rp>)</rp></ruby>は\n 走った。<br>雨。</p></body></html>",
      ),
    ]);
    expect(source.files[0]!.lines).toEqual([
      "第一章",
      "　｜神崎《かんざき》は 走った。",
      "雨。",
    ]);
    expect(globalThis).not.toHaveProperty("hacked");
  });

  it("1 行の JSON は行で指せる形に広げる", async () => {
    const source = await readAiImportSource([file("a.json", '{"名前":"零"}')]);
    expect(source.files[0]!.lines).toEqual(["{", '  "名前":"零"', "}"]);
  });

  it("JSON の数・重複した名前・文字列の中の記号を変えない", async () => {
    const json =
      '{"id":12345678901234567890,"2":"b","1":[],"memo":"a, {b} \\" [","memo":"c","v":1.0,"list":[1,{"x":2}]}';
    const many = '{\n\t"id": 1.0,\n\t"a": [1, 2]\n}';
    const source = await readAiImportSource([
      file("a.json", json),
      file("b.json", many),
    ]);
    const lines = source.files[0]!.lines;
    expect(lines.length).toBeGreaterThan(8);
    expect(lines.map((line) => line.trim()).join("")).toBe(json);
    expect(source.files[1]!.lines.join("\n")).toBe(many);
  });

  it("HTML の古い中央寄せと、改行入りの読みでも行が崩れない", async () => {
    const source = await readAiImportSource([
      file(
        "a.html",
        "<p>a</p><center>題</center>b<ruby>零<rt>ぜ\nろ</rt></ruby>",
      ),
    ]);
    expect(source.files[0]!.lines).toEqual(["a", "題", "b｜零《ぜ ろ》"]);
  });

  it("ほかのファイルと一緒に選んだ ZIP は、理由を分けて知らせる", async () => {
    const source = await readAiImportSource([
      file("a.txt", "a"),
      file("b.zip", "x"),
    ]);
    expect(source.skipped).toEqual([
      { path: "b.zip", reason: "zip-with-others" },
    ]);
  });
});

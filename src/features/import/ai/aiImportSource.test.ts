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
    expect(source.files[0]!.lines).toEqual(["{", '  "名前": "零"', "}"]);
  });
});

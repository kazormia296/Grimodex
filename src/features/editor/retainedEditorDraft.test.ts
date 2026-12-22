import { describe, expect, it } from "vitest";
import type { UnplacedBeat } from "./beat/unplacedBeatsStore";
import { mergeRestoredBeats } from "./retainedEditorDraft";

const beat = (id: string, text = id): UnplacedBeat => ({
  id,
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [{ type: "text", text }],
});
// 読んだ DB の列（基点の形）。id が残る形なので、基点の文字列から id を取り出せる。
const readDocOf = (beats: UnplacedBeat[]) => JSON.stringify(beats);

describe("mergeRestoredBeats（戻す置き場の列）", () => {
  it("選ぶ画面の後に変わったものが無ければ、組の列をそのまま戻す", () => {
    expect(
      mergeRestoredBeats(
        [beat("a")],
        readDocOf([beat("a")]),
        [beat("a")],
        [beat("a")],
      ),
    ).toEqual([beat("a")]);
  });

  it("読込みの間に置き場へ入り、DB の列に無い生成の行は、組に無くても残す", () => {
    expect(
      mergeRestoredBeats(
        [],
        readDocOf([beat("saved")]),
        [beat("saved"), beat("gen")],
        [beat("saved"), beat("gen")],
      ),
    ).toEqual([beat("gen")]);
  });

  it("DB の列にある行で組に無いもの（本文に配置した分）は、読み直しで置き場に入っても二重にしない", () => {
    expect(
      mergeRestoredBeats(
        [],
        readDocOf([beat("x")]),
        [beat("gen")],
        [beat("x"), beat("gen")],
      ),
    ).toEqual([beat("gen")]);
  });

  it("選ぶ画面の後に外された組の行は外す", () => {
    expect(
      mergeRestoredBeats(
        [beat("a"), beat("b")],
        readDocOf([]),
        [beat("a"), beat("b")],
        [beat("a")],
      ),
    ).toEqual([beat("a")]);
  });

  it("選ぶ画面の後に変えられた組の行は、今の版にする", () => {
    expect(
      mergeRestoredBeats(
        [beat("a", "old")],
        readDocOf([]),
        [beat("a", "old")],
        [beat("a", "new")],
      ),
    ).toEqual([beat("a", "new")]);
  });

  it("選ぶ画面の後に変えられた DB の行（組に無い）は残す", () => {
    expect(
      mergeRestoredBeats(
        [],
        readDocOf([beat("x")]),
        [beat("x", "v1")],
        [beat("x", "v2")],
      ),
    ).toEqual([beat("x", "v2")]);
  });

  it("選ぶ画面の時点に無かった組の行は、組の版を保つ", () => {
    expect(mergeRestoredBeats([beat("p")], readDocOf([]), [], [])).toEqual([
      beat("p"),
    ]);
  });
});

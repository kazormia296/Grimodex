import { describe, expect, it } from "vitest";
import { reconcileSceneBody } from "./sceneBodyReconcile";

function doc(...content: object[]): string {
  return JSON.stringify({ type: "doc", content });
}

function paragraph(text: string) {
  return { type: "paragraph", content: [{ type: "text", text }] };
}

const a = paragraph("朝");
const b = paragraph("窓を開ける");
const c = paragraph("夜");
const x = paragraph("扉を開ける");
const y = paragraph("本を開ける");

describe("reconcileSceneBody", () => {
  it("同じ本文は最上位のブロックごとに same を返す", () => {
    const beat = { type: "sceneBeat", attrs: { id: "b" } };
    const generated = { type: "generatedProseBlock", content: [a, b] };
    const blocks = [beat, generated, c];
    const body = doc(...blocks);
    expect(reconcileSceneBody(body, body, body)).toEqual(
      blocks.map((block) => ({
        kind: "same",
        base: block,
        mine: block,
        saved: block,
      })),
    );
  });

  it.each([
    [x, b, "mineOnly"],
    [b, y, "savedOnly"],
    [x, y, "both"],
    [x, x, "same"],
  ] as const)(
    "段落の一語の変更を分類する: %s / %s → %s",
    (mine, saved, kind) => {
      expect(reconcileSceneBody(doc(b), doc(mine), doc(saved))).toEqual([
        { kind, base: b, mine, saved },
      ]);
    },
  );

  it("途中の追加・削除で後続の一致や別の変更をずらさない", () => {
    expect(
      reconcileSceneBody(doc(a, b, c), doc(a, x, b, c), doc(a, c)),
    ).toEqual([
      { kind: "same", base: a, mine: a, saved: a },
      { kind: "added", base: null, mine: x, saved: null },
      { kind: "removed", base: b, mine: b, saved: null },
      { kind: "same", base: c, mine: c, saved: c },
    ]);
  });

  it("先頭の一致候補より長い共通部分列を優先する", () => {
    const body = doc(a, b, c);
    expect(reconcileSceneBody(body, doc(c, a, b), body)).toEqual([
      { kind: "added", base: null, mine: c, saved: null },
      { kind: "same", base: a, mine: a, saved: a },
      { kind: "same", base: b, mine: b, saved: b },
      { kind: "removed", base: c, mine: null, saved: c },
    ]);
  });

  it("同じ隙間では先頭から対にして余りを追加・削除にする", () => {
    expect(
      reconcileSceneBody(doc(a, b, c), doc(x, c), doc(a, b, c, y)),
    ).toEqual([
      { kind: "mineOnly", base: a, mine: x, saved: a },
      { kind: "removed", base: b, mine: null, saved: b },
      { kind: "same", base: c, mine: c, saved: c },
      { kind: "added", base: null, mine: null, saved: y },
    ]);
  });

  it("両方の追加を位置順に比べ、両方が削除した行は返さない", () => {
    expect(reconcileSceneBody(doc(a, b), doc(x, c, a), doc(x, y, a))).toEqual([
      { kind: "same", base: null, mine: x, saved: x },
      { kind: "both", base: null, mine: c, saved: y },
      { kind: "same", base: a, mine: a, saved: a },
    ]);
  });

  it("一方が削除し、もう一方が書き換えた行は both にする", () => {
    expect(reconcileSceneBody(doc(b), doc(), doc(y))).toEqual([
      { kind: "both", base: b, mine: null, saved: y },
    ]);
  });

  it("基点不明なら列同士を結び、片方にしかない行も both にする", () => {
    expect(reconcileSceneBody(null, doc(a, b, c), doc(x, a, y, c))).toEqual([
      { kind: "both", base: null, mine: null, saved: x },
      { kind: "same", base: null, mine: a, saved: a },
      { kind: "both", base: null, mine: b, saved: y },
      { kind: "same", base: null, mine: c, saved: c },
    ]);
  });

  it.each(["{", "null", "{}", '{"type":"doc","content":{}}'])(
    "読めない列 %s は空として扱い、基点不明とは区別する",
    (invalid) => {
      expect(reconcileSceneBody(invalid, doc(a), invalid)).toEqual([
        { kind: "added", base: null, mine: a, saved: null },
      ]);
      expect(reconcileSceneBody(doc(a), invalid, doc(a))).toEqual([
        { kind: "removed", base: a, mine: null, saved: a },
      ]);
    },
  );

  it("入れ子のキー順は無視し、配列順の違いは残す", () => {
    const base = { type: "generatedProseBlock", content: [a, b] };
    const mine = {
      content: [
        { content: [{ text: "朝", type: "text" }], type: "paragraph" },
        b,
      ],
      type: "generatedProseBlock",
    };
    const saved = { ...base, content: [b, a] };
    expect(reconcileSceneBody(doc(base), doc(mine), doc(saved))).toEqual([
      { kind: "savedOnly", base, mine, saved },
    ]);
  });
});

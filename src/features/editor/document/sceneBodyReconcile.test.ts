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

  it.each([
    ["追加", "mineOnly", doc(), doc(a), doc()],
    ["追加", "savedOnly", doc(), doc(), doc(a)],
    ["削除", "mineOnly", doc(a), doc(), doc(a)],
    ["削除", "savedOnly", doc(a), doc(a), doc()],
  ])("片側だけの区切りの%sを %s にする", (_, kind, base, mine, saved) => {
    const rows = reconcileSceneBody(base, mine, saved);
    expect(rows.map((row) => row.kind)).toEqual([kind]);
  });

  it("この画面の追加と保存側の削除を区別し、後続の一致をずらさない", () => {
    expect(
      reconcileSceneBody(doc(a, b, c), doc(a, x, b, c), doc(a, c)),
    ).toEqual([
      { kind: "same", base: a, mine: a, saved: a },
      { kind: "mineOnly", base: null, mine: x, saved: null },
      { kind: "savedOnly", base: b, mine: b, saved: null },
      { kind: "same", base: c, mine: c, saved: c },
    ]);
  });

  it("長い共通部分列を優先し、この画面での移動の両端を mineOnly にする", () => {
    const body = doc(a, b, c);
    expect(reconcileSceneBody(body, doc(c, a, b), body)).toEqual([
      { kind: "mineOnly", base: null, mine: c, saved: null },
      { kind: "same", base: a, mine: a, saved: a },
      { kind: "same", base: b, mine: b, saved: b },
      { kind: "mineOnly", base: c, mine: null, saved: c },
    ]);
  });

  it("同じ隙間では先頭から対にして余りを変更した側で分類する", () => {
    expect(
      reconcileSceneBody(doc(a, b, c), doc(x, c), doc(a, b, c, y)),
    ).toEqual([
      { kind: "mineOnly", base: a, mine: x, saved: a },
      { kind: "mineOnly", base: b, mine: null, saved: b },
      { kind: "same", base: c, mine: c, saved: c },
      { kind: "savedOnly", base: null, mine: null, saved: y },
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

  it.each(["{", '{"type":"doc","content":{}}'])(
    "読めない基点 %s は基点不明と同じく一致だけを same にする",
    (invalid) => {
      const mine = doc(a, b, c);
      const saved = doc(x, a, y, c);
      expect(reconcileSceneBody(invalid, mine, saved)).toEqual(
        reconcileSceneBody(null, mine, saved),
      );
    },
  );

  it.each(["{", "null", "{}", '{"type":"doc","content":{}}'])(
    "読めない本文 %s は基点なら不明、この画面と保存側なら空として扱う",
    (invalid) => {
      expect(reconcileSceneBody(invalid, doc(a), invalid)).toEqual([
        { kind: "both", base: null, mine: a, saved: null },
      ]);
      expect(reconcileSceneBody(doc(a), invalid, doc(a))).toEqual([
        { kind: "mineOnly", base: a, mine: null, saved: a },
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

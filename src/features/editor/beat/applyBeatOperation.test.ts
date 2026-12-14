import { describe, expect, it } from "vitest";
import { applyBeatOperation, type BeatOperation } from "./applyBeatOperation";

function text(value: string, source = "ai") {
  return [
    {
      type: "text",
      text: value,
      marks: [{ type: "authorship", attrs: { source } }],
    },
  ];
}

const before = {
  id: "X",
  beatType: "guided" as const,
  pov: "p1",
  collapsed: true,
  extra: { a: 1, b: [2, 3] },
  content: text("元"),
};
const current = {
  extra: { b: [2, 3], a: 1 },
  content: text("元"),
  collapsed: true,
  pov: "p1",
  beatType: "guided",
  id: "X",
};
const content = text("新", "human");
const add = { kind: "add", beat: before } as const;
const edit = { kind: "edit", before, content } as const;
const remove = { kind: "delete", before } as const;
const other = { ...before, id: "Y", content: text("別") };
const legacy = {
  custom: "旧",
  content: [{ type: "paragraph", content: text("旧") }],
};
const placed = new Set(["Z"]);

function expectWrite(
  op: BeatOperation,
  input: readonly object[],
  expected: object[],
) {
  const original = structuredClone(input);
  const result = applyBeatOperation(input, placed, op);
  expect(input).toStrictEqual(original);
  expect(result).toStrictEqual({ status: "write", beats: expected });
  if (result.status !== "write") throw new Error("書込み結果がない");
  for (const beat of [other, legacy]) {
    expect(result.beats[expected.indexOf(beat)]).toBe(beat);
  }
  return result.beats;
}

describe("applyBeatOperation", () => {
  it("追加は末尾、編集はその位置の本文だけ、空で削除はその位置だけ", () => {
    expectWrite(add, [other, legacy], [other, legacy, before]);
    const beats = [other, current, legacy];
    expectWrite(edit, beats, [other, { ...current, content }, legacy]);
    expectWrite(remove, beats, [other, legacy]);
  });

  it("直前の成功値を基点に、追加後の更新・編集の戻し・追加取消ができる", () => {
    const added = expectWrite(add, [other, legacy], [other, legacy, before]);
    const updated = expectWrite({ ...edit, before: added[2] }, added, [
      other,
      legacy,
      { ...before, content },
    ]);
    const restored = expectWrite(
      { kind: "edit", before: updated[2], content: before.content },
      updated,
      [other, legacy, before],
    );
    expectWrite({ ...remove, before: restored[2] }, restored, [other, legacy]);
  });

  it.each([
    [add, current],
    [edit, { ...current, content }],
  ] as const)(
    "$kind: 意図した状態と全体が一致した時だけ書込み不要",
    (op, beat) => {
      const beats = [other, beat, legacy];
      expect(applyBeatOperation(beats, placed, op)).toStrictEqual({
        status: "unchanged",
      });
      expect(applyBeatOperation(beats, new Set(["X"]), op)).toStrictEqual({
        status: "rejected",
        reason: "placed",
      });
      expect(
        applyBeatOperation([{ ...beat, pov: null }], placed, op),
      ).toStrictEqual({
        status: "rejected",
        reason: op.kind === "add" ? "id-conflict" : "changed",
      });
    },
  );

  describe.each([add, edit, remove])("$kind", (op) => {
    function rejects(beats: unknown, reason: string, ids = placed) {
      expect(applyBeatOperation(beats, ids, op)).toStrictEqual({
        status: "rejected",
        reason,
      });
    }

    it("番号なし・重複・配置済みを区別し、再追加しない", () => {
      if (op.kind !== "add") rejects([other, legacy], "missing");
      rejects([current, other, current], "duplicate");
      rejects(op.kind === "add" ? [] : [current], "placed", new Set(["X"]));
    });

    it.each([
      ["文", { content: text("別") }],
      ["出典", { content: text("元", "human") }],
      ["種類", { beatType: "free" }],
      ["視点", { pov: "p2" }],
      ["折畳み", { collapsed: false }],
      ["未知の属性", { extra: { a: 1, b: [3, 2] } }],
    ])("%s の変更を拒否", (_, patch) => {
      rejects(
        [other, { ...current, ...patch }, legacy],
        op.kind === "add" ? "id-conflict" : "changed",
      );
    });

    it("配列でない値や不正な要素を拒否", () => {
      for (const invalid of [
        null,
        {},
        "[]",
        [null],
        [current, 1],
        [[]],
        Array(1),
      ]) {
        rejects(invalid, "invalid-beats");
      }
    });
  });

  it("対象番号なしでは古い要素に触らない", () => {
    expect(
      applyBeatOperation([legacy], placed, { ...remove, before: legacy }),
    ).toStrictEqual({
      status: "rejected",
      reason: "invalid-operation",
    });
  });
});

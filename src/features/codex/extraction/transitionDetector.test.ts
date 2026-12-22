// 今の動きの記録であり、望ましい動きの宣言ではない。意図して動きを変える時は期待値も一緒に変える。
import { describe, expect, it } from "vitest";
import type {
  StateTrackHypothesis,
  StateTrackPoint,
} from "@/features/narrative-extraction/ir/inferences/stateTrack";
import type { StateTransitionHypothesis } from "@/features/narrative-extraction/ir/inferences/stateTransition";
import type { StateAssertionValue } from "@/features/narrative-extraction/ir/observations/stateAssertion";
import { detectStateTransitions } from "./transitionDetector";

const a = { kind: "text", text: "甲" } as const;
const b = { kind: "text", text: "乙" } as const;
const option = { kind: "enum", optionRef: "O1" } as const;
const entity = { kind: "entity", entityLocalId: "e1" } as const;
const clear = { kind: "clear" } as const;
const timeless = { temporalMode: "timeless" } as const;

function point(
  n: number,
  value: StateAssertionValue,
  overrides: Partial<StateTrackPoint> = {},
): StateTrackPoint {
  return {
    observationId: `o${n}`,
    value,
    temporalMode: "current",
    anchorDocumentRef: `S${n}`,
    retrospectiveOnly: false,
    durability: "moderate",
    ...overrides,
  };
}

function track(
  points: StateTrackPoint[],
  trackId = "t1",
  durability: StateTrackPoint["durability"] = "major",
): StateTrackHypothesis {
  return {
    trackId,
    observationRefs: points.map((p) => p.observationId),
    payload: {
      entityId: "ent:a",
      facetKey: "role.current",
      durability,
      points,
    },
    epistemic: {
      polarity: "uncertain",
      commitment: "belief",
      support: "inferred",
      narrativeFrame: "reported",
    },
  };
}

function transition(
  transitionId: string,
  n: number,
  fromValue: StateAssertionValue | null,
  toValue: StateAssertionValue,
  overrides: Partial<StateTransitionHypothesis["payload"]> = {},
  narrativeFrame: "primary" | "memory" = "primary",
): StateTransitionHypothesis {
  return {
    transitionId,
    observationRefs: [`o${n}`],
    payload: {
      entityId: "ent:a",
      facetKey: "role.current",
      trackId: "t1",
      fromValue,
      toValue,
      magnitude: "major",
      durability: "major",
      anchorDocumentRef: `S${n}`,
      retrospectiveOnly: false,
      ...overrides,
    },
    epistemic: {
      polarity: "affirmed",
      commitment: "story-fact",
      support: "direct",
      narrativeFrame,
    },
  };
}

function expectTransitions(
  tracks: StateTrackHypothesis[],
  expected: StateTransitionHypothesis[],
) {
  let seq = 0;
  const actual = detectStateTransitions(tracks, {
    createId: () => `tr${++seq}`,
  });
  expect(actual).toEqual(expected);
  expect(seq).toBe(expected.length);
}

describe("状態の変化の検出の今の動き", () => {
  it.each(["current", "historical", "prospective", "unknown"] as const)(
    "今の動き：最初の値が%sなら値なしからの変化になる",
    (temporalMode) => {
      expectTransitions(
        [track([point(1, a, { temporalMode })])],
        [transition("tr1", 1, null, a)],
      );
    },
  );

  it("今の動き：最初の値がtimelessなら変化にならない", () => {
    expectTransitions([track([point(1, a, timeless)])], []);
  });

  it("今の動き：場面が変わっても同じ値なら最初の変化だけを返す", () => {
    expectTransitions(
      [track([point(1, a), point(2, { ...a })])],
      [transition("tr1", 1, null, a)],
    );
  });

  it("今の動き：timelessの後に同じ値が続いても変化にならない", () => {
    expectTransitions([track([point(1, a, timeless), point(2, { ...a })])], []);
  });

  it("今の動き：元の値に戻る時も直前の値からの変化を返す", () => {
    const points = [point(1, a), point(2, b), point(3, a)];
    expectTransitions(
      [track(points)],
      [
        transition("tr1", 1, null, a),
        transition("tr2", 2, a, b),
        transition("tr3", 3, b, a),
      ],
    );
  });

  it("今の動き：timeless同士でも値が違えば変化になる", () => {
    const points = [point(1, a, timeless), point(2, b, timeless)];
    expectTransitions([track(points)], [transition("tr1", 2, a, b)]);
  });

  it("今の動き：回想だけの点も次の比較に使い、その点だけ回想扱いにする", () => {
    const points = [
      point(1, a),
      point(2, b, { retrospectiveOnly: true }),
      point(3, a),
    ];
    expectTransitions(
      [track(points)],
      [
        transition("tr1", 1, null, a),
        transition("tr2", 2, a, b, { retrospectiveOnly: true }, "memory"),
        transition("tr3", 3, b, a),
      ],
    );
  });

  it("今の動き：別のトラックに直前の値を引き継がない", () => {
    const tracks = [track([point(1, a)]), track([point(2, a)], "t2")];
    expectTransitions(tracks, [
      transition("tr1", 1, null, a),
      transition("tr2", 2, null, a, { trackId: "t2" }),
    ]);
  });

  it("今の動き：最初の値がclearなら値なしからの変化になる", () => {
    expectTransitions(
      [track([point(1, clear)])],
      [transition("tr1", 1, null, clear)],
    );
  });

  it.each([option, entity, clear])(
    "今の動き：$kindでtimelessの後に同じ値が続いても変化にならない",
    (value) => {
      const points = [point(1, value, timeless), point(2, { ...value })];
      expectTransitions([track(points)], []);
    },
  );

  it.each([
    ["選択肢の参照", option, { kind: "enum", optionRef: "O2" }],
    ["項目の参照", entity, { kind: "entity", entityLocalId: "e2" }],
    ["clearと文字列", clear, a],
    [
      "文字列と選択肢",
      { kind: "text", text: "X" },
      { kind: "enum", optionRef: "X" },
    ],
    ["末尾の空白", a, { kind: "text", text: "甲 " }],
  ] as const)("今の動き：%sの違いは変化になる", (_, from, to) => {
    const points = [point(1, from, timeless), point(2, to)];
    expectTransitions([track(points)], [transition("tr1", 2, from, to)]);
  });

  it("今の動き：点のないトラックは変化を返さない", () => {
    expectTransitions([track([])], []);
  });

  it("今の動き：場面なしの変化にトラックの持続性と既定の認識情報を使う", () => {
    const points = [point(1, a, { anchorDocumentRef: null })];
    expectTransitions(
      [track(points)],
      [transition("tr1", 1, null, a, { anchorDocumentRef: null })],
    );
  });

  it.each([
    ["moderate", "moderate"],
    ["transient", "minor"],
  ] as const)(
    "今の動き：トラックの持続性が%sなら変化の大きさは%sになる",
    (durability, magnitude) => {
      const points = [point(1, a, { anchorDocumentRef: null })];
      expectTransitions(
        [track(points, "t1", durability)],
        [
          transition("tr1", 1, null, a, {
            anchorDocumentRef: null,
            durability,
            magnitude,
          }),
        ],
      );
    },
  );
});

// 今の動きの記録であり、望ましい動きの宣言ではない。意図して動きを変える時は期待値も一緒に変える。
import { describe, expect, it } from "vitest";
import type { PhaseBoundaryHypothesis } from "@/features/narrative-extraction/ir/inferences/phaseBoundary";
import {
  matchExistingPhase,
  type ExistingPhaseCatalogRecord,
  type ExistingPhaseMatch,
} from "./existingPhaseMatcher";

function boundary(
  labelSuggestion: string | null = "負傷後",
): PhaseBoundaryHypothesis {
  return {
    boundaryId: "b1",
    observationRefs: [],
    payload: {
      entityId: "ent:a",
      anchorDocumentRef: "S1",
      labelSuggestion,
      transitions: [],
      persistence: { kind: "proposal", reason: "major-durable" },
    },
    epistemic: {
      polarity: "affirmed",
      commitment: "story-fact",
      support: "direct",
      narrativeFrame: "primary",
    },
  };
}

function row(
  ref: string,
  overrides: Partial<ExistingPhaseCatalogRecord> = {},
): ExistingPhaseCatalogRecord {
  return {
    ref,
    entityId: "ent:a",
    anchorDocumentRef: "S1",
    label: "負傷後",
    expectedVersion: 3,
    ...overrides,
  };
}

function resolved(
  ref: string,
  method: "exact-anchor" | "exact-label",
  expectedVersion = 3,
): ExistingPhaseMatch {
  return { status: "resolved", ref, method, expectedVersion };
}

describe("既存の時期との照合の今の動き", () => {
  it("今の動き：名前が違っても場面が同じならその時期と版を返す", () => {
    const catalog = [row("P1", { label: "負傷前", expectedVersion: 7 })];
    expect(matchExistingPhase(boundary(), catalog)).toEqual(
      resolved("P1", "exact-anchor", 7),
    );
  });

  it("今の動き：名前の一致より場面の一致を優先する", () => {
    const catalog = [
      row("P1", { anchorDocumentRef: "S2" }),
      row("P2", { label: "負傷前" }),
    ];
    expect(matchExistingPhase(boundary(), catalog)).toEqual(
      resolved("P2", "exact-anchor"),
    );
  });

  it("今の動き：同じ場面が複数なら名前で絞らず一覧順に候補を返す", () => {
    const catalog = [row("P2"), row("P1", { label: "負傷前" })];
    expect(matchExistingPhase(boundary(), catalog)).toEqual({
      status: "ambiguous",
      candidates: [
        { ref: "P2", score: 100, methods: ["exact-anchor"] },
        { ref: "P1", score: 100, methods: ["exact-anchor"] },
      ],
    });
  });

  it("今の動き：場面が違っても名前が同じならその時期と版を返す", () => {
    const catalog = [
      row("P1", { anchorDocumentRef: "S2", expectedVersion: 7 }),
    ];
    expect(matchExistingPhase(boundary(), catalog)).toEqual(
      resolved("P1", "exact-label", 7),
    );
  });

  it("今の動き：場面のない行も名前で照合する", () => {
    const catalog = [row("P1", { anchorDocumentRef: null })];
    expect(matchExistingPhase(boundary(), catalog)).toEqual(
      resolved("P1", "exact-label"),
    );
  });

  it.each([
    ["前後の空白と大文字小文字", " Captain ", "captain"],
    ["濁点の分離と合成", "\u30AB\u3099\u30FC\u30C9", "\u30AC\u30FC\u30C9"],
  ])("今の動き：%sの違いは同じ名前とみなす", (_, suggestion, label) => {
    const catalog = [row("P1", { anchorDocumentRef: "S2", label })];
    expect(matchExistingPhase(boundary(suggestion), catalog)).toEqual(
      resolved("P1", "exact-label"),
    );
  });

  it("今の動き：全角と半角は違う名前とみなす", () => {
    const catalog = [row("P1", { anchorDocumentRef: "S2", label: "A班" })];
    expect(matchExistingPhase(boundary("Ａ班"), catalog)).toEqual({
      status: "none",
    });
  });

  it("今の動き：同じ名前が複数なら一覧順に候補を返す", () => {
    const catalog = [
      row("P2", { anchorDocumentRef: "S3" }),
      row("P1", { anchorDocumentRef: "S2" }),
    ];
    expect(matchExistingPhase(boundary(), catalog)).toEqual({
      status: "ambiguous",
      candidates: [
        { ref: "P2", score: 80, methods: ["exact-label"] },
        { ref: "P1", score: 80, methods: ["exact-label"] },
      ],
    });
  });

  it("今の動き：一覧が空なら一致しない", () => {
    expect(matchExistingPhase(boundary(), [])).toEqual({ status: "none" });
  });

  it("今の動き：場面も名前も違えば一致しない", () => {
    const catalog = [row("P1", { anchorDocumentRef: "S2", label: "負傷前" })];
    expect(matchExistingPhase(boundary(), catalog)).toEqual({ status: "none" });
  });

  it("今の動き：場面が違い名前の案がなければ一致しない", () => {
    const catalog = [row("P1", { anchorDocumentRef: "S2" })];
    expect(matchExistingPhase(boundary(null), catalog)).toEqual({
      status: "none",
    });
  });

  it("今の動き：別の項目なら場面も名前も同じでも一致しない", () => {
    const catalog = [row("P1", { entityId: "ent:b" })];
    expect(matchExistingPhase(boundary(), catalog)).toEqual({ status: "none" });
  });

  it("今の動き：同じ場面の件数に別の項目の行を含めない", () => {
    const catalog = [row("P1", { entityId: "ent:b" }), row("P2")];
    expect(matchExistingPhase(boundary(), catalog)).toEqual(
      resolved("P2", "exact-anchor"),
    );
  });
});

import { describe, expect, it, vi } from "vitest";
import type { CodexSnapshot } from "./diff";

vi.mock("@/features/codex/context/codexHiddenFromAi", () => ({
  visibleCodexForAi: vi.fn(async (ids: readonly string[]) => ({
    ids: ids.filter((id) => id === "visible-entry"),
    suppressed: new Set<string>(),
  })),
}));

import { filterImpactReferenceDetails } from "./impactReferenceVisibility";

function snapshot(
  details: CodexSnapshot["details"],
  phases: CodexSnapshot["phases"] = [],
): CodexSnapshot {
  return {
    name: "Aria",
    aliases: [],
    summary: "",
    contentPlain: "",
    details,
    phases,
  };
}

describe("filterImpactReferenceDetails の旧 baseline（型の情報なし）", () => {
  it("同じ欄の現在の型が text なら、旧値も text として扱い、両側に残す", async () => {
    const result = await filterImpactReferenceDetails(
      "p1",
      snapshot([{ name: "年齢", value: "15" }]),
      snapshot([{ name: "年齢", value: "17", fieldType: "text" }]),
    );
    expect(result.baseline?.details).toEqual([{ name: "年齢", value: "15" }]);
    expect(result.current.details).toEqual([
      { name: "年齢", value: "17", fieldType: "text" },
    ]);
  });

  it("Phase の詳細の上書きも、同じ Phase の同じ欄の現在の型で判定する", async () => {
    const result = await filterImpactReferenceDetails(
      "p1",
      snapshot(
        [],
        [
          {
            phaseId: "ph1",
            label: "中盤",
            summary: null,
            contentPlain: null,
            details: [{ name: "年齢", value: "15" }],
          },
        ],
      ),
      snapshot(
        [],
        [
          {
            phaseId: "ph1",
            label: "中盤",
            summary: null,
            contentPlain: null,
            details: [{ name: "年齢", value: "17", fieldType: "dropdown" }],
          },
        ],
      ),
    );
    expect(result.baseline?.phases?.[0]?.details).toEqual([
      { name: "年齢", value: "15" },
    ]);
    expect(result.current.phases?.[0]?.details).toHaveLength(1);
  });

  it("現在に無い欄の旧値は、種類を確かめられないので送らない（現在の同名の欄も落とす）", async () => {
    const result = await filterImpactReferenceDetails(
      "p1",
      snapshot([
        { name: "削除された欄", value: "visible-entry" },
        { name: "残る欄", value: "x" },
      ]),
      snapshot([{ name: "残る欄", value: "y", fieldType: "text" }]),
    );
    expect(result.baseline?.details).toEqual([{ name: "残る欄", value: "x" }]);
    expect(result.current.details).toEqual([
      { name: "残る欄", value: "y", fieldType: "text" },
    ]);
  });

  it("現在が codex_reference の欄は、旧値も参照先の id として可視性を確かめる", async () => {
    const hiddenTarget = await filterImpactReferenceDetails(
      "p1",
      snapshot([{ name: "所属", value: "hidden-entry" }]),
      snapshot([
        { name: "所属", value: "visible-entry", fieldType: "codex_reference" },
      ]),
    );
    expect(hiddenTarget.baseline?.details).toEqual([]);
    expect(hiddenTarget.current.details).toEqual([]);

    const visibleTarget = await filterImpactReferenceDetails(
      "p1",
      snapshot([{ name: "所属", value: "visible-entry" }]),
      snapshot([
        { name: "所属", value: "visible-entry", fieldType: "codex_reference" },
      ]),
    );
    expect(visibleTarget.baseline?.details).toHaveLength(1);
    expect(visibleTarget.current.details).toHaveLength(1);
  });

  it("現在の型が無い（旧い現在側）なら、旧値は送らない", async () => {
    const result = await filterImpactReferenceDetails(
      "p1",
      snapshot([{ name: "年齢", value: "15" }]),
      snapshot([{ name: "年齢", value: "17" }]),
    );
    expect(result.baseline?.details).toEqual([]);
    expect(result.current.details).toEqual([]);
  });
});

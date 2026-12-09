import { describe, expect, it } from "vitest";
import type {
  ChronicleRelation,
  ChronicleScenePosition,
} from "../features/chronicle/chronicleOrder.js";
import { fitChronicleList } from "./chronicleListBudget.js";

const scene = { currentScene: { id: "scene", time: null } };
const noScene = { currentScene: null };
const count = (text: string) => text.length;
const entry = (
  id: string,
  marker: ChronicleScenePosition = "unknown",
  relation: ChronicleRelation = "unknown",
  dated = true,
  title = "event",
) => ({ row: { id, title, position: marker }, marker, relation, dated });

describe("fitChronicleList", () => {
  const shortList = [entry("a"), entry("b")];
  const original = {
    character: "Aya",
    ...scene,
    events: shortList.map(({ row }) => row),
  };
  const originalTokens = count(JSON.stringify(original));

  it.each([undefined, originalTokens + 1, originalTokens])(
    "preserves the exact JSON bytes at cap %s",
    (cap) => {
      const result = fitChronicleList(
        { character: "Aya", ...scene },
        shortList,
        cap,
        count,
      );
      expect(JSON.stringify(result.content)).toBe(JSON.stringify(original));
      expect(result.tokensUsed).toBe(originalTokens);
    },
  );

  it("selects by marker and proximity, while emitting rows in date order", () => {
    const rows = [
      entry("b1", "before", "before"),
      entry("b2", "before", "before"),
      entry("c1", "current", "before"),
      entry("s1", "concurrent", "concurrent"),
      entry("s2", "concurrent", "concurrent"),
      entry("a1", "after", "after"),
      entry("a2", "after", "after"),
      entry("c2", "current", "after"),
      entry("u1", "unknown", "unknown", false),
      entry("u2", "unknown", "unknown", false, "too large".repeat(150)),
    ];
    const prefixes = [
      ["c1"],
      ["c1", "c2"],
      ["c1", "s1", "c2"],
      ["c1", "s1", "s2", "c2"],
      ["b2", "c1", "s1", "s2", "c2"],
      ["b1", "b2", "c1", "s1", "s2", "c2"],
      ["b1", "b2", "c1", "s1", "s2", "a1", "c2"],
      ["b1", "b2", "c1", "s1", "s2", "a1", "a2", "c2"],
      ["b1", "b2", "c1", "s1", "s2", "a1", "a2", "c2", "u1"],
    ];
    for (const ids of prefixes) {
      const exactTarget = count(
        JSON.stringify({
          ...scene,
          omitted: { earlier: 0, later: 0, undated: 0 },
          events: rows
            .filter(({ row }) => ids.includes(row.id))
            .map(({ row }) => row),
        }),
      );
      const cap = Math.ceil(exactTarget / 0.95);
      const result = fitChronicleList(scene, rows, cap, count);
      expect(result.content.events.map(({ id }) => id)).toEqual(ids);
      expect(result.tokensUsed).toBeLessThanOrEqual(Math.floor(cap * 0.95));
    }
  });

  it("skips a huge current row and counts omitted current rows by date", () => {
    const huge = '長い題「引用」"🦉'.repeat(100);
    const rows = [
      entry("omitted-before", "current", "before", true, huge),
      entry("kept", "current", "after", true, '「題」"🙂'),
      entry("omitted-after", "current", "after", true, huge),
      entry("omitted-undated", "current", "unknown", false, huge),
    ];
    const codePoints = (text: string) => [...text].length;
    const result = fitChronicleList(scene, rows, 190, codePoints);
    expect(result.content).toEqual({
      ...scene,
      omitted: { earlier: 1, later: 1, undated: 1 },
      events: [rows[1]!.row],
    });
    expect(result.tokensUsed).toBe(codePoints(JSON.stringify(result.content)));
    expect(result.tokensUsed).toBeLessThanOrEqual(180);
  });

  it("stops at the first row that will not fit when there is no scene", () => {
    const rows = [
      entry("first"),
      entry("oversized", "unknown", "unknown", true, "wide".repeat(200)),
      entry("third", "unknown", "unknown", false),
    ];
    expect(fitChronicleList(noScene, rows, 240, count).content).toEqual({
      ...noScene,
      omitted: { earlier: 0, later: 1, undated: 1 },
      events: [rows[0]!.row],
    });
    expect(fitChronicleList(scene, rows, 240, count).content.events).toEqual([
      rows[0]!.row,
      rows[2]!.row,
    ]);
  });

  it("returns the original if even the empty result with counts cannot fit", () => {
    expect(fitChronicleList(noScene, shortList, 1, count)).toEqual({
      content: { ...noScene, events: shortList.map(({ row }) => row) },
      tokensUsed: count(
        JSON.stringify({ ...noScene, events: shortList.map(({ row }) => row) }),
      ),
    });
  });

  it("remeasures joined JSON and drops the last additions without quadratic recounts", () => {
    const rows = Array.from({ length: 4_000 }, (_, index) =>
      entry(String(index).padStart(4, "0"), "before", "before"),
    );
    let rowCounts = 0;
    let jsonCounts = 0;
    const countWithJoinCost = (text: string) => {
      if (text.startsWith('{"id":')) rowCounts++;
      if (text.startsWith('{"currentScene":')) jsonCounts++;
      return text.length + (text.split("},{").length - 1) * 8;
    };
    const cap = 90_000;
    const result = fitChronicleList(scene, rows, cap, countWithJoinCost);
    const retained = result.content.events.length;
    expect(retained).toBeGreaterThan(0);
    expect(result.content.events).toEqual(
      rows.slice(-retained).map((e) => e.row),
    );
    expect(rowCounts).toBe(rows.length);
    expect(jsonCounts).toBeLessThan(20);
    expect(result.tokensUsed).toBe(
      countWithJoinCost(JSON.stringify(result.content)),
    );
    expect(result.tokensUsed).toBeLessThanOrEqual(85_500);
  });
});

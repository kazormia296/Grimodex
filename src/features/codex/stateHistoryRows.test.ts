import { describe, expect, it } from "vitest";
import type { CodexStateHistoryItem } from "@/lib/codexStateHistory";
import { toCodexStateHistoryRows } from "./stateHistoryRows";

const RAW_IDS = ["change:internal-7", "change:internal-8", "scene:internal-9"];

const change: CodexStateHistoryItem = {
  kind: "change",
  changeId: "change:internal-7",
  version: 3,
  deleted: true,
  facetKey: "role.current",
  sceneId: "scene:internal-9",
  startUtf16: 12,
  placement: { kind: "outsideReadingOrder" },
  before: { kind: "text", text: "前の値" },
  after: { kind: "ended" },
};

const unreadable: CodexStateHistoryItem = {
  kind: "unreadable",
  changeId: "change:internal-8",
};

describe("toCodexStateHistoryRows", () => {
  it("numbers the rows in list order from 1", () => {
    const rows = toCodexStateHistoryRows([change, unreadable, change]);

    expect(rows.map((row) => row.ordinal)).toEqual([1, 2, 3]);
  });

  it("exposes only the displayable fields plus the two internal keys", () => {
    const [row] = toCodexStateHistoryRows([change]);

    expect(Object.keys(row).sort()).toEqual(
      [
        "after",
        "attributeKey",
        "before",
        "deleted",
        "key",
        "kind",
        "ordinal",
        "placement",
        "sceneRef",
        "version",
      ].sort(),
    );
  });

  it("shows no raw internal id in any field meant for display", () => {
    const rows = toCodexStateHistoryRows([change, unreadable]);
    const displayed = rows.flatMap((row) =>
      Object.entries(row)
        .filter(([name]) => name !== "key" && name !== "sceneRef")
        .map(([, value]) => JSON.stringify(value)),
    );

    for (const raw of RAW_IDS) {
      expect(displayed.some((text) => text.includes(raw))).toBe(false);
    }
  });

  it("keeps the internal ids only for matching and for the scene lookup", () => {
    const [row] = toCodexStateHistoryRows([change]);

    expect(row).toMatchObject({
      kind: "change",
      key: "change:internal-7",
      sceneRef: "scene:internal-9",
      version: 3,
      deleted: true,
      attributeKey: "role.current",
    });
  });

  it("gives an unreadable row only its number and its key", () => {
    const [row] = toCodexStateHistoryRows([unreadable]);

    expect(row).toEqual({
      kind: "unreadable",
      key: "change:internal-8",
      ordinal: 1,
    });
  });

  it("returns no rows for an empty list", () => {
    expect(toCodexStateHistoryRows([])).toEqual([]);
  });
});

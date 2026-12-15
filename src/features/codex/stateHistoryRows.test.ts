import { describe, expect, it } from "vitest";
import type { CodexStateHistoryItem } from "@/lib/codexStateHistory";
import {
  toCodexStateHistoryRows,
  toCodexStateHistorySceneRefs,
} from "./stateHistoryRows";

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
  it("numbers the rows in list order from 1, and uses the number as the key", () => {
    const rows = toCodexStateHistoryRows([change, unreadable, change]);

    expect(rows.map((row) => row.ordinal)).toEqual([1, 2, 3]);
    expect(rows.map((row) => row.key)).toEqual([1, 2, 3]);
  });

  it("keeps only the displayable fields and the number, with no internal id field", () => {
    const [changeRow] = toCodexStateHistoryRows([change]);
    const [unreadableRow] = toCodexStateHistoryRows([unreadable]);

    expect(Object.keys(changeRow).sort()).toEqual(
      [
        "after",
        "attributeKey",
        "before",
        "deleted",
        "key",
        "kind",
        "ordinal",
        "placement",
        "version",
      ].sort(),
    );
    expect(Object.keys(unreadableRow).sort()).toEqual(
      ["key", "kind", "ordinal"].sort(),
    );
  });

  it("shows no raw internal id anywhere in the rows", () => {
    const serialized = JSON.stringify(
      toCodexStateHistoryRows([change, unreadable]),
    );

    for (const raw of RAW_IDS) {
      expect(serialized).not.toContain(raw);
    }
  });

  it("gives the change's values, version and placement, not its ids", () => {
    const [row] = toCodexStateHistoryRows([change]);

    expect(row).toEqual({
      kind: "change",
      key: 1,
      ordinal: 1,
      version: 3,
      deleted: true,
      attributeKey: "role.current",
      before: { kind: "text", text: "前の値" },
      after: { kind: "ended" },
      placement: { kind: "outsideReadingOrder" },
    });
  });

  it("gives an unreadable row only its number", () => {
    const [row] = toCodexStateHistoryRows([unreadable]);

    expect(row).toEqual({ kind: "unreadable", key: 1, ordinal: 1 });
  });

  it("returns no rows for an empty list", () => {
    expect(toCodexStateHistoryRows([])).toEqual([]);
  });
});

describe("toCodexStateHistorySceneRefs", () => {
  it("gives the scene of each readable change with its row number, skipping unreadable rows", () => {
    const refs = toCodexStateHistorySceneRefs([change, unreadable, change]);

    expect(refs).toEqual([
      { ordinal: 1, sceneId: "scene:internal-9" },
      { ordinal: 3, sceneId: "scene:internal-9" },
    ]);
  });

  it("returns nothing when the list has no readable change", () => {
    expect(toCodexStateHistorySceneRefs([unreadable])).toEqual([]);
  });
});

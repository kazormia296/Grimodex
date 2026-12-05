import { describe, expect, it } from "vitest";
import type { IdentityCorrectionSurfaceResolution } from "../../../../electron/shared/ipcContract";
import type { CodexStructureCatalogSnapshot } from "../codexStructureExtractionStore";
import {
  groupIdentityCorrectionScenes,
  identityCorrectionScenesCoverOccurrences,
} from "./identityCorrectionSceneGroups";

const catalog: CodexStructureCatalogSnapshot = {
  entities: [
    { ref: "X", sourceKey: "entry-x", name: "X", typeRef: "T" },
    { ref: "Y", sourceKey: "entry-y", name: "Y", typeRef: "T" },
    { ref: "Z", sourceKey: "entry-z", name: "Z", typeRef: "T" },
  ],
  types: [{ ref: "T", sourceKey: "type", slug: "person", label: "人物" }],
};

type Scene = IdentityCorrectionSurfaceResolution["byScene"][number];

const none = (sceneId: string | null): Scene => ({
  sceneId,
  outcome: { kind: "none" },
});

const bound = (sceneId: string | null, entryId: string): Scene => ({
  sceneId,
  outcome: {
    kind: "bound",
    entryId,
    ruleRevisionId: `rule-${entryId}`,
    scope: "scene",
  },
});

function split(
  byScene: IdentityCorrectionSurfaceResolution["byScene"],
  fallbackRef: string | null = null,
) {
  return groupIdentityCorrectionScenes(byScene, catalog, fallbackRef);
}

describe("groupIdentityCorrectionScenes", () => {
  it("同じ結び先なら分けない", () => {
    expect(split([none("a"), none("b")])).toBeNull();
    expect(split([bound("a", "entry-y"), bound("b", "entry-y")])).toBeNull();
    expect(split([bound("a", "entry-y"), none("b")], "Y")).toBeNull();
  });

  it("空、conflict、sceneId null は分けない", () => {
    expect(split([])).toBeNull();
    expect(
      split([
        bound("a", "entry-y"),
        { sceneId: "b", outcome: { kind: "conflict", ruleRevisionIds: ["r"] } },
      ]),
    ).toBeNull();
    expect(split([bound("a", "entry-y"), none(null)])).toBeNull();
  });

  it("項目 Y と残りを出現順で分け、fallback が別 ref でも分ける", () => {
    const input = [bound("a", "entry-y"), none("b"), none("c")];

    expect(split(input)).toEqual([
      { sceneIds: ["a"], byScene: [input[0]] },
      { sceneIds: ["b", "c"], byScene: [input[1], input[2]] },
    ]);
    expect(split(input, "X")).toEqual([
      { sceneIds: ["a"], byScene: [input[0]] },
      { sceneIds: ["b", "c"], byScene: [input[1], input[2]] },
    ]);
  });

  it("Y、Z、残りを分け、fallback Z なら残りを Z にまとめる", () => {
    const input = [bound("a", "entry-y"), bound("b", "entry-z"), none("c")];

    expect(split(input)).toEqual([
      { sceneIds: ["a"], byScene: [input[0]] },
      { sceneIds: ["b"], byScene: [input[1]] },
      { sceneIds: ["c"], byScene: [input[2]] },
    ]);
    expect(split(input, "Z")).toEqual([
      { sceneIds: ["a"], byScene: [input[0]] },
      { sceneIds: ["b", "c"], byScene: [input[1], input[2]] },
    ]);
  });

  it("名簿に無い項目は残りに入り、outcome を none にする", () => {
    const input = [bound("a", "missing"), none("b"), bound("c", "entry-y")];

    expect(split(input)).toEqual([
      { sceneIds: ["a", "b"], byScene: [none("a"), input[1]] },
      { sceneIds: ["c"], byScene: [input[2]] },
    ]);
  });

  it("全 sceneId を重複なく一度ずつ含める", () => {
    const input = [
      bound("a", "entry-y"),
      none("b"),
      bound("c", "entry-z"),
      none("d"),
    ];
    const groups = split(input)!;
    const groupedIds = groups.flatMap(({ sceneIds }) => sceneIds);

    expect(groupedIds).toHaveLength(input.length);
    expect(new Set(groupedIds).size).toBe(input.length);
    expect(new Set(groupedIds)).toEqual(
      new Set(input.map(({ sceneId }) => sceneId)),
    );
  });
});

describe("identityCorrectionScenesCoverOccurrences", () => {
  it("同じ場面で複数回出た表記も全出現と規則の場面を対応づける", () => {
    expect(
      identityCorrectionScenesCoverOccurrences(
        ["a", "a", "a", "b", "b"],
        [none("a"), none("b")],
      ),
    ).toBe(true);
  });

  it("場面を特定できない出現があれば分割しない", () => {
    expect(
      identityCorrectionScenesCoverOccurrences(
        ["a", null, "b"],
        [none("a"), none("b")],
      ),
    ).toBe(false);
  });
});

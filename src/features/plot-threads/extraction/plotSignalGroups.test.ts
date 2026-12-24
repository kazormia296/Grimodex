// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { ThreadDevelopmentInference } from "@/features/narrative-extraction/ir/inferences/threadDevelopment";
import {
  buildThreadSignalIndex,
  buildThreadSignalIndexWithCounts,
} from "./signalIndex";
import {
  buildPlotThreadSeedManifest,
  buildPlotThreadSeedManifestWithCounts,
} from "./seedManifest";

function development(
  developmentId: string,
  documentRef: string,
  materiality: "moderate" | "minor" = "moderate",
): ThreadDevelopmentInference {
  return {
    inferenceId: developmentId,
    kind: "plot.thread-development",
    payload: {
      developmentId,
      documentRef,
      sourceEventInferenceIds: [],
      sourceStateInferenceIds: [],
      sourceGoalInferenceIds: [],
      sourceConflictInferenceIds: [],
      sourceQuestionInferenceIds: [],
      advancement: "progresses",
      materiality,
      centrality: "secondary",
      explanation: "同じ名前の事件",
    },
  };
}

const seedOptions = {
  createId: () => "seed-1",
  resolveHasCoreConcern: () => true,
  resolveExactEvidenceSites: () => 2,
};

describe("実行内のプロットのまとまり", () => {
  it("同名でも解決した鍵が違えば別のまとまりと seed にする", () => {
    const index = buildThreadSignalIndexWithCounts(
      [development("d1", "s1"), development("d2", "s2")],
      { resolveClusterKey: ({ developmentId }) => `key:${developmentId}` },
    );
    expect([...index.byClusterKey.keys()]).toEqual(["key:d1", "key:d2"]);
    let nextId = 0;
    const manifest = buildPlotThreadSeedManifestWithCounts(index, {
      ...seedOptions,
      createId: () => `seed-${++nextId}`,
    });
    expect(manifest.entries).toMatchObject([
      { seedId: "seed-1", clusterKey: "key:d1", developmentIds: ["d1"] },
      { seedId: "seed-2", clusterKey: "key:d2", developmentIds: ["d2"] },
    ]);
  });

  it.each([
    { secondRef: "s1", refs: ["s1", "s2"], passes: true },
    { secondRef: "s2", refs: ["s2"], passes: false },
  ])(
    "文書参照の種類で判定し、偽でも行を残す: $refs",
    ({ secondRef, refs, passes }) => {
      const index = buildThreadSignalIndexWithCounts(
        [development("d1", "s2"), development("d2", secondRef)],
        { resolveClusterKey: () => "a" },
      );
      expect(buildPlotThreadSeedManifestWithCounts(index, seedOptions)).toEqual(
        {
          entries: [
            {
              seedId: "seed-1",
              clusterKey: "a",
              developmentIds: ["d1", "d2"],
              documentRefs: refs,
              meetsNewThreadMinimum: passes,
            },
          ],
          unresolvedCount: 0,
          nonMaterialCount: 0,
        },
      );
    },
  );

  it.each([
    { sites: 1, core: true },
    { sites: 2, core: false },
  ])(
    "正確な根拠が不足するか中心の関心がなければ偽: $sites, $core",
    ({ sites, core }) => {
      const index = buildThreadSignalIndexWithCounts(
        [development("d1", "s1"), development("d2", "s2")],
        { resolveClusterKey: () => "a" },
      );
      const manifest = buildPlotThreadSeedManifestWithCounts(index, {
        ...seedOptions,
        resolveExactEvidenceSites: () => sites,
        resolveHasCoreConcern: () => core,
      });
      expect(manifest.entries[0]?.meetsNewThreadMinimum).toBe(false);
    },
  );

  it("null と空文字の鍵を未解決として数え、どのまとまりにも入れない", () => {
    const index = buildThreadSignalIndexWithCounts(
      [development("d1", "s1"), development("d2", "s2")],
      {
        resolveClusterKey: ({ developmentId }) =>
          developmentId === "d1" ? null : "",
      },
    );
    expect(index.entries).toEqual([]);
    expect(index.byClusterKey.size).toBe(0);
    expect(index.unresolvedCount).toBe(2);
    expect(buildPlotThreadSeedManifestWithCounts(index, seedOptions)).toEqual({
      entries: [],
      unresolvedCount: 2,
      nonMaterialCount: 0,
    });
  });

  it("空白だけの鍵も未解決として数え、どのまとまりにも入れない", () => {
    const keys = new Map([
      ["d1", " "],
      ["d2", "\t\u3000 "],
      ["d3", "a"],
    ]);
    const index = buildThreadSignalIndexWithCounts(
      [
        development("d1", "s1"),
        development("d2", "s2"),
        development("d3", "s3"),
      ],
      {
        resolveClusterKey: ({ developmentId }) =>
          keys.get(developmentId) ?? null,
      },
    );
    expect(index.entries.map((e) => e.developmentId)).toEqual(["d3"]);
    expect([...index.byClusterKey.keys()]).toEqual(["a"]);
    expect(index.unresolvedCount).toBe(2);
    expect(index.nonMaterialCount).toBe(0);
  });

  it("単なる言及は鍵を解決せず、未解決とは別に数える", () => {
    const resolveClusterKey = vi
      .fn()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce("a");
    const index = buildThreadSignalIndexWithCounts(
      [
        development("d1", "s1", "minor"),
        development("d2", "s2"),
        development("d3", "s3"),
      ],
      { resolveClusterKey },
    );
    expect(resolveClusterKey).toHaveBeenCalledTimes(2);
    expect(index.nonMaterialCount).toBe(1);
    expect(
      buildPlotThreadSeedManifestWithCounts(index, seedOptions),
    ).toMatchObject({
      entries: [{ developmentIds: ["d3"] }],
      unresolvedCount: 1,
      nonMaterialCount: 1,
    });
  });

  it("生成関数がなければ既定の ID を発行しない", () => {
    const index = buildThreadSignalIndexWithCounts([development("d1", "s1")], {
      resolveClusterKey: () => "a",
    });
    expect(() =>
      // @ts-expect-error 新しい関数では createId が必須。
      buildPlotThreadSeedManifestWithCounts(index, {
        resolveHasCoreConcern: () => true,
        resolveExactEvidenceSites: () => 2,
      }),
    ).toThrow(TypeError);
  });

  it("既存の索引と seed の戻り値には件数を追加しない", () => {
    const index = buildThreadSignalIndex(
      [development("d1", "s1", "minor"), development("d2", "s2")],
      { resolveClusterKey: () => null },
    );
    expect(index).toStrictEqual({ entries: [], byClusterKey: new Map() });
    expect(buildPlotThreadSeedManifest(index, seedOptions)).toStrictEqual({
      entries: [],
    });
  });
});

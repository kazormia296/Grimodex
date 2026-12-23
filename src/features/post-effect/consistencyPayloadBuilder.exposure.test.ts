import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { computeInputHash } from "./canonicalize";
import { readExposureInputs } from "./consistencyExposureRead";
import {
  buildMultiPayload,
  CONSISTENCY_PROMPT_VERSION,
} from "./consistencyPayloadBuilder";

vi.mock(import("./consistencyExposureRead"), async (importOriginal) => ({
  ...(await importOriginal()),
  readExposureInputs: vi.fn(),
}));
const read = vi.mocked(readExposureInputs);
const nodes = [
  makeNodeData({ id: "folder", nodeType: "folder" }),
  makeNodeData({ id: "s1", parentId: "folder", sortOrder: "s1" }),
  makeNodeData({ id: "s2", parentId: "folder", sortOrder: "s2" }),
];
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: { getState: () => ({ nodes }) },
}));
vi.mock("@/features/codex/phaseStore", () => ({
  usePhaseStore: {
    getState: () => ({
      sceneTimeIndex: buildSceneTimeIndex(nodes),
      resolutionMode: "reading",
    }),
  },
}));

const entries = ["a", "b"].map((id) => ({
  id,
  name: id,
  type: "character",
  summary: null,
  content: "{}",
  contextMode: "always",
}));
const select = vi.hoisted(() =>
  vi.fn((fields?: object) => ({
    from() {
      return this;
    },
    innerJoin() {
      return this;
    },
    leftJoin() {
      return this;
    },
    where: async () => (fields ? [] : entries),
  })),
);
vi.mock("@/db/client", () => ({ db: { select } }));
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: async () => [],
  listDetailOverridesByPhaseIds: async () => [],
}));

function inputs({
  contextMode = "always",
  override = "always",
  order = "s1",
  mode = "reading",
} = {}) {
  const phase = (id: string, contextModeOverride: string | null) => ({
    id,
    anchorNodeId: "s1",
    contextModeOverride,
  });
  return {
    entries: new Map([
      ["a", { contextMode, phases: [phase("ph1", override)] }],
      ["b", { contextMode: "always", phases: [phase("ph2", null)] }],
    ]),
    tree: [
      ["s1", null, "scene", order, null, null],
      ["s2", null, "scene", "s2", null, null],
    ],
    resolutionMode: mode,
  };
}

const payload = entries.map(({ id, name, type, summary }) => ({
  id,
  name,
  type,
  summary,
  content_plain: "",
  detail_values: [],
}));
const build = () => buildMultiPayload("p", "project", null, "model");

describe("章と作品の校閲の公開指定", () => {
  beforeEach(() => {
    read.mockReset();
    select.mockClear();
  });

  it.each([
    ["項目の指定", { contextMode: "hidden" }, 1],
    ["Phase の上書き", { override: "hidden" }, 1],
    ["場面の並び順", { order: "s3" }, 0],
    ["解決モード", { mode: "story" }, 0],
  ] as const)(
    "%sの変更を全場面と入力鍵に反映する",
    async (_, change, count) => {
      read
        .mockResolvedValueOnce(inputs())
        .mockResolvedValueOnce(inputs(change));
      const { scenes, excludedCount, inputHash } = await build();
      const kept = [payload[1]];
      expect(scenes.map((s) => s.codex_payload_json)).toEqual([
        JSON.stringify(kept),
        JSON.stringify(kept),
      ]);
      expect(excludedCount).toBe(count);
      expect(inputHash).toBe(
        await computeInputHash({
          promptVersion: CONSISTENCY_PROMPT_VERSION,
          model: "model",
          effectType: "consistency",
          codex: [kept, kept],
          scene: "|",
          scope: "project:all",
        }),
      );
    },
  );

  it("片方にない項目を両場面から外し、項目ごとに数える", async () => {
    const base = inputs();
    const now = inputs();
    base.entries.delete("a");
    base.entries.set("対象外", { contextMode: "hidden", phases: [] });
    now.entries.delete("b");
    read.mockResolvedValueOnce(base).mockResolvedValueOnce(now);
    const result = await buildMultiPayload("p", "folder", "folder", "model");
    expect(result.scenes.map((s) => s.codex_payload_json)).toEqual([
      "[]",
      "[]",
    ]);
    expect(result.excludedCount).toBe(2);
  });

  it("場面の組み立て前後で同じ指定なら文字列を保つ", async () => {
    read.mockResolvedValue(inputs());
    const { scenes, excludedCount } = await build();
    expect(read.mock.calls).toEqual([["p"], ["p"]]);
    expect(read).toHaveBeenCalledBefore(select);
    expect(read.mock.invocationCallOrder[1]).toBeGreaterThan(
      select.mock.invocationCallOrder.at(-1)!,
    );
    expect(scenes.map((s) => s.codex_payload_json)).toEqual([
      JSON.stringify(payload),
      JSON.stringify(payload),
    ]);
    expect(excludedCount).toBe(0);
  });

  it.each([1, 2])("%i 回目の読みの失敗を返す", async (step) => {
    if (step === 2) read.mockResolvedValueOnce(inputs());
    const error = new Error("db");
    read.mockRejectedValueOnce(error);
    await expect(build()).rejects.toBe(error);
  });

  it.each([
    "intra_scene_consistency",
    "typo_detection",
    "review",
    "meta_structure",
  ] as const)("%s は公開指定を読まない", async (effect) => {
    const result = await buildMultiPayload(
      "p",
      "project",
      null,
      "model",
      effect,
    );
    expect(read).not.toHaveBeenCalled();
    expect(result.excludedCount).toBe(0);
  });
});

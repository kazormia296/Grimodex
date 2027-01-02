import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import { resolveCodexContextsForAi } from "@/features/codex/context/resolveCodexContextsForAi";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { computeInputHash } from "./canonicalize";
import { buildTypoPayload } from "./typoPayloadBuilder";
import { buildPseudoCommentPayload } from "./pseudoCommentPayloadBuilder";
import { readExposureInputs } from "./consistencyExposureRead";
import {
  buildMultiPayload,
  CONSISTENCY_PROMPT_VERSION,
} from "./consistencyPayloadBuilder";

vi.mock(import("./canonicalize"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, computeInputHash: vi.fn(actual.computeInputHash) };
});
vi.mock(import("@/features/codex/context/resolveCodexContextsForAi"), {
  spy: true,
});
vi.mock(import("./consistencyExposureRead"), async (importOriginal) => ({
  ...(await importOriginal()),
  readExposureInputs: vi.fn(),
}));
const read = vi.mocked(readExposureInputs);
const initialNodes = [
  makeNodeData({ id: "folder", nodeType: "folder" }),
  makeNodeData({ id: "s1", parentId: "folder", sortOrder: "s1" }),
  makeNodeData({ id: "s2", parentId: "folder", sortOrder: "s2" }),
];
let nodes = initialNodes;
let resolutionMode = "reading";
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: { getState: () => ({ nodes }) },
}));
vi.mock("@/features/codex/phaseStore", () => ({
  clearUnverifiedPhaseList: () => undefined,
  hasUnverifiedPhaseList: () => false,
  usePhaseStore: {
    getState: () => ({
      sceneTimeIndex: buildSceneTimeIndex(nodes),
      resolutionMode,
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
let candidates = entries;
let details: {
  entryId: string;
  definitionId: string;
  name: string;
  value: string | null;
  fieldType: string;
}[] = [];
let phaseOnly = false;
let bodies: string[] = [];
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
    where: async () => {
      if (!fields) return candidates;
      if ("content" in fields && bodies.length)
        return [{ content: bodies.shift() }];
      return "definitionId" in fields ? details : [];
    },
  })),
);
vi.mock("@/db/client", () => ({ db: { select } }));
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: async () =>
    phaseOnly
      ? [
          {
            id: "ph1",
            entryId: "a",
            anchorNodeId: "s1",
            contextModeOverride: "always",
            summaryOverride: null,
            contentOverride: null,
          },
        ]
      : [],
  listDetailOverridesByPhaseIds: async () =>
    phaseOnly ? [{ phaseId: "ph1", definitionId: "d", value: "青" }] : [],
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
    includedDefinitions: new Set<string>(),
    detailOwners: [] as { entryId: string; definitionId: string }[],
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
const fixedHash = (codex: unknown[]) =>
  computeInputHash({
    promptVersion: CONSISTENCY_PROMPT_VERSION,
    model: "model",
    effectType: "consistency",
    codex: [codex, codex],
    scene: "|",
    scope: "project:all",
  });

async function checkFiltered(
  base: ReturnType<typeof inputs>,
  now: ReturnType<typeof inputs>,
  kept: unknown[],
  count: number,
) {
  const original = await fixedHash(kept);
  const hashes = [];
  for (let i = 0; i < 2; i++) {
    read.mockResolvedValueOnce(base).mockResolvedValueOnce(now);
    const { scenes, excludedCount, inputHash } = await build();
    expect(scenes.map((s) => s.codex_payload_json)).toEqual([
      JSON.stringify(kept),
      JSON.stringify(kept),
    ]);
    expect(excludedCount).toBe(count);
    expect(computeInputHash).toHaveBeenLastCalledWith(
      expect.objectContaining({ codex: [kept, kept] }),
    );
    expect(inputHash).not.toBe(original);
    hashes.push(inputHash);
  }
  expect(hashes[0]).not.toBe(hashes[1]);
}

describe("章と作品の校閲の公開指定", () => {
  beforeEach(() => {
    nodes = initialNodes;
    resolutionMode = "reading";
    candidates = entries;
    bodies = [];
    details = [];
    phaseOnly = false;
    read.mockReset();
    select.mockClear();
    vi.mocked(resolveCodexContextsForAi).mockClear();
  });

  it.each([
    ["項目の指定", { contextMode: "hidden" }, 1],
    ["Phase の上書き", { override: "hidden" }, 1],
    ["場面の並び順", { order: "s3" }, 0],
    ["解決モード", { mode: "story" }, 0],
  ] as const)(
    "%sの変更を全場面と入力鍵に反映する",
    async (_, change, count) => {
      await checkFiltered(inputs(), inputs(change), [payload[1]], count);
    },
  );

  const beat = { type: "sceneBeat", content: [{ type: "text", text: "構成" }] };
  const generated = {
    type: "generatedProseBlock",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "生成文" }] },
    ],
  };
  const doc = (...content: object[]) =>
    JSON.stringify({ type: "doc", content });
  const withBeats = doc(beat, {
    type: "blockquote",
    content: [beat, generated],
  });

  it.each([true, false])(
    "読者向けの送信文と入力鍵は生成文だけ（ビートあり=%s）",
    async (hasBeats) => {
      const body = hasBeats ? withBeats : doc(generated);
      bodies = [body, body, body, hasBeats ? doc(beat) : doc()];
      const expected = { model: "model", scene: "生成文", scope: "scene:s1" };
      const typo = {
        ...expected,
        promptVersion: "typo_detection_v1.2",
        effectType: "typo_detection",
      };
      expect(await buildTypoPayload("s1", "model")).toEqual({
        sceneText: "生成文\n",
        inputHash: await computeInputHash(typo),
      });
      expect(
        await buildPseudoCommentPayload("s1", "model", "読者", "説明"),
      ).toEqual({
        sceneText: "生成文\n",
        inputHash: await computeInputHash({
          ...expected,
          promptVersion: "pseudo_comment_v2.1",
          effectType: "pseudo_comment",
          scope: "scene:s1|persona:読者|brief:説明",
        }),
      });
      const result = await buildMultiPayload(
        "p",
        "folder",
        "folder",
        "model",
        "typo_detection",
      );
      expect(result.scenes.map(({ scene_text }) => scene_text)).toEqual([
        "生成文\n",
        "",
      ]);
      expect(result.inputHash).toBe(
        await computeInputHash({
          ...typo,
          scene: "生成文|",
          scope: "folder:folder",
        }),
      );
    },
  );

  it.each([
    ["consistency", "consistency_v1.4"],
    ["intra_scene_consistency", "intra_scene_consistency_v1.2"],
    ["review", "review_v1.1"],
    ["meta_structure", "meta_structure_v1.2"],
  ] as const)(
    "%s はビートを含めた送信文と入力鍵を変えない",
    async (effectType, promptVersion) => {
      bodies = [withBeats, doc(beat)];
      read.mockResolvedValue(inputs());
      const result = await buildMultiPayload(
        "p",
        "project",
        null,
        "model",
        effectType,
      );
      expect(result.scenes.map(({ scene_text }) => scene_text)).toEqual([
        "構成構成生成文\n",
        "構成",
      ]);
      expect(result.inputHash).toBe(
        await computeInputHash({
          promptVersion,
          effectType,
          model: "model",
          scene: "構成構成生成文|構成",
          scope: "project:all",
          ...(effectType === "consistency"
            ? { codex: [payload, payload] }
            : {}),
        }),
      );
    },
  );

  it("基準を読んだ後の木と Phase 設定を組み立てに使う", async () => {
    read
      .mockImplementationOnce(async () => {
        nodes = [makeNodeData({ id: "s3" })];
        resolutionMode = "story";
        return inputs();
      })
      .mockResolvedValue(inputs());
    expect((await build()).scenes.map((s) => s.scene_id)).toEqual(["s3"]);
    const [{ sceneTimeIndex, resolutionMode: mode }] = vi.mocked(
      resolveCodexContextsForAi,
    ).mock.calls[0];
    expect([...sceneTimeIndex.readingOrder.keys()]).toEqual(["s3"]);
    expect(mode).toBe("story");
  });

  it.each([true, false])(
    "参照先の変更を全場面と鍵に反映する（項目の選定: %s）",
    async (selected) => {
      const base = inputs();
      const now = inputs({ contextMode: "hidden" });
      if (!selected) {
        candidates = [{ ...entries[0], contextMode: "mentioned" }, entries[1]];
        base.entries.get("a")!.contextMode = "mentioned";
      }
      details = ["a", "文字", "b"].map((value) => ({
        entryId: "b",
        definitionId: value,
        name: value,
        value,
        fieldType: value === "文字" ? "text" : "codex_reference",
      }));
      read.mockResolvedValue(base);
      const before = JSON.parse((await build()).scenes[0].codex_payload_json);
      expect(before.at(-1).detail_values).toContainEqual({
        name: "a",
        value: "a",
      });
      const kept = [
        {
          ...payload[1],
          detail_values: [
            { name: "文字", value: "文字" },
            { name: "b", value: "b" },
          ],
        },
      ];
      await checkFiltered(base, now, kept, selected ? 1 : 0);
    },
  );

  it.each(["含めない", "定義を削除", "Phase のみ", "値を追加"])(
    "詳細欄の指定を全場面と鍵に反映する（%s）",
    async (change) => {
      const base = inputs();
      const now = inputs();
      base.includedDefinitions.add("d");
      phaseOnly = change === "Phase のみ";
      details = [
        {
          entryId: "a",
          definitionId: "d",
          name: "色",
          value: phaseOnly ? null : "青",
          fieldType: "text",
        },
      ];
      read.mockResolvedValue(base);
      const before = await build();
      for (const scene of before.scenes) {
        expect(JSON.parse(scene.codex_payload_json)[0].detail_values).toEqual([
          { name: "色", value: "青" },
        ]);
      }
      const owner = { entryId: "a", definitionId: "d" };
      if (change !== "値を追加") base.detailOwners.push(owner);
      if (change !== "定義を削除") now.detailOwners.push(owner);
      await checkFiltered(base, now, [payload[1]], 1);
    },
  );

  it("詳細欄を含める変更では入力鍵を保つ", async () => {
    const base = inputs();
    const now = inputs();
    now.includedDefinitions.add("d");
    now.detailOwners.push({ entryId: "a", definitionId: "d" });
    read.mockResolvedValueOnce(base).mockResolvedValueOnce(now);
    const result = await build();
    expect(result.excludedCount).toBe(0);
    expect(result.inputHash).toBe(await fixedHash(payload));
  });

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
    const { scenes, excludedCount, inputHash } = await build();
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
    expect(inputHash).toBe(await fixedHash(payload));
    expect((await build()).inputHash).toBe(inputHash);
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

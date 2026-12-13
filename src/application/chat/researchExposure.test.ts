import { expect, it } from "vitest";
import { createResearchExposureUnion } from "./researchExposure";

const phase = (id: number) => ({ phaseId: `p${id}`, phaseVersion: 0 });
const entry = (id: number) => ({
  entryId: `e${id}`,
  entryVersion: 0,
  released: true,
  appliedPhases: [phase(1)],
});

it("読みが無い場合も none の道具だけの場合も空配列を残す", () => {
  const union = createResearchExposureUnion("", null);
  expect(union.finish()).toEqual({ exposure: [] });
  union.add("list_chapters", {});
  union.add("search_events", { exposure: [entry(1)] });
  expect(union.finish()).toEqual({ exposure: [] });
});

it.each([null, "other"])(
  "起点の場面が異なると読みの前も解除済みの読みの後も欄を付けない（%s）",
  (effectiveSceneId) => {
    const union = createResearchExposureUnion("scene", effectiveSceneId);
    expect(union.finish()).toEqual({});
    union.add("search_codex", { exposure: [entry(1)] });
    expect(union.finish()).toEqual({});
  },
);

it("別の道具で読んだ同一項目は重複する Phase も含めて一つにまとめる", () => {
  const union = createResearchExposureUnion("scene", "scene");
  union.add("search_codex", { exposure: [entry(1)] });
  const merged = { ...entry(1), appliedPhases: [phase(1), phase(2)] };
  union.add("list_events", { exposure: [entry(2), merged] });
  expect(union.finish()).toEqual({ exposure: [merged, entry(2)] });
});

it.each([
  { released: false, appliedPhases: [] },
  { entryVersion: 1 },
  { appliedPhases: [{ ...phase(1), phaseVersion: 1 }] },
  { entryVersion: -1 },
  { appliedPhases: [{ ...phase(2), phaseVersion: Number.NaN }] },
])("同じ項目の解除・版が矛盾または不明なら欄を付けない: %j", (change) => {
  const union = createResearchExposureUnion(null, null);
  union.add("search_codex", { exposure: [entry(1)] });
  union.add("get_codex_entry", { exposure: [{ ...entry(1), ...change }] });
  expect(union.finish()).toEqual({});
});

it("項目は重複を除いて 4096 件まで記録する", () => {
  const union = createResearchExposureUnion(null, null);
  const exposure = Array.from({ length: 4096 }, (_, i) => entry(i));
  union.add("search_codex", { exposure });
  union.add("list_events", { exposure: [entry(0)] });
  expect(union.finish().exposure).toHaveLength(4096);
  union.add("list_events", { exposure: [entry(4096)] });
  expect(union.finish()).toEqual({});
});

it("Phase は項目ごとに重複を除いて 512 件まで記録する", () => {
  const union = createResearchExposureUnion(null, null);
  const appliedPhases = Array.from({ length: 512 }, (_, i) => phase(i));
  union.add("search_codex", { exposure: [{ ...entry(1), appliedPhases }] });
  union.add("list_events", { exposure: [entry(1), entry(2)] });
  expect(union.finish().exposure?.[0]?.appliedPhases).toEqual(appliedPhases);
  union.add("list_events", {
    exposure: [{ ...entry(1), appliedPhases: [phase(512)] }],
  });
  expect(union.finish()).toEqual({});
});

it.each([
  ["search_codex", {}],
  ["get_codex_entry", { error: "失敗" }],
  // 読みの間に状態の印が変わると、成功しても露出欄がない（DR-A3R-29）。
  ["get_chronicle_state", {}],
  ["unknown", { exposure: [] }],
  ["constructor", { exposure: [] }],
] as const)("%s が不完全なら後の読みが正常でも欄を付けない", (name, result) => {
  const union = createResearchExposureUnion(null, null);
  union.add(name, result);
  union.add("search_codex", { exposure: [entry(1)] });
  expect(union.finish()).toEqual({});
});

it("未対応の道具は配列があっても不完全とする", () => {
  const union = createResearchExposureUnion(null, null, {
    future: "unsupported",
  });
  union.add("future", { exposure: [] });
  expect(union.finish()).toEqual({});
});

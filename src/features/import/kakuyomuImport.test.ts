// @vitest-environment happy-dom
import { strToU8, zipSync } from "fflate";
import { expect, it, vi } from "vitest";
import { createNode } from "@/features/tree/api";
import { importTree } from "./importApi";
import { parseKakuyomuZip } from "./kakuyomuParser";

vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "p",
}));
vi.mock("@/features/timelapse/rebaseline", () => ({
  rebaselineScenesAtTail: vi.fn(),
}));
vi.mock("@/features/tree/api", () => ({
  listNodes: async () => [],
  createNode: vi.fn(async () => ({})),
}));

it("カクヨム: 本文中の【通知】以降も同じ場面に入る", async () => {
  const parsed = parseKakuyomuZip(
    zipSync({
      "about.txt": strToU8("【タイトル】\nTest\n\n【目次】\n1. First"),
      "episode_0001.txt": strToU8(
        "【タイトル】\nFirst\n\n【本文（3行）】\nSTART\n【通知】\nEND-ONLY",
      ),
    }),
  );
  expect(parsed.warnings).toEqual([]);
  expect(
    await importTree(
      { projectId: "p", language: "ja", workspace: null },
      parsed.tree,
    ),
  ).toMatchObject({
    errors: [],
    imported: 2,
  });
  const scene = vi
    .mocked(createNode)
    .mock.calls.find(([node]) => node.nodeType === "scene");
  expect(scene?.[0].content).toContain("START");
  expect(scene?.[0].content).toContain("【通知】");
  expect(scene?.[0].content).toContain("END-ONLY");
});

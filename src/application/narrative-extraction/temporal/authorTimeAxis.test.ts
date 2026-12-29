import { expect, it } from "vitest";
import type { Binding } from "@/features/editor/sceneMeta/sceneScopeTypes";
import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";
import { authorTimeAxis } from "./authorTimeAxis";

const main = scopeDefaultAxes(MAIN_LINE_REFS);
const alternate = scopeDefaultAxes({ ...MAIN_LINE_REFS, timeline: "A" });
const unknown = {
  timeline: { kind: "unresolved", reason: "legacy-axis-unknown" },
  worldline: { kind: "unresolved", reason: "legacy-axis-unknown" },
  narrativeLayer: { kind: "unresolved", reason: "legacy-axis-unknown" },
} as const;
const scene = (sceneId: string, queryIdentity: typeof main) => ({
  sceneId,
  queryIdentity,
});

it("resolves scene, absent-link, borrowed and rejected event axes", () => {
  const identities = new Map<string, Binding["queryIdentity"]>([
    ["main", main],
    ["alternate", alternate],
    ["unknown", unknown],
  ]);
  expect(authorTimeAxis(scene("main", main), identities)).toEqual({
    kind: "primary",
  });
  expect(authorTimeAxis({ linkedSceneIds: ["missing"] }, identities)).toEqual({
    kind: "primary",
  });
  expect(authorTimeAxis({ linkedSceneIds: ["alternate"] }, identities)).toEqual(
    {
      kind: "alternate",
      key: "A:worldline%3Aprime:layer%3Amanuscript",
    },
  );
  expect(
    authorTimeAxis({ linkedSceneIds: ["alternate", "main"] }, identities),
  ).toBeNull();
  expect(authorTimeAxis({ linkedSceneIds: ["unknown"] }, identities)).toEqual({
    kind: "primary",
  });
});

it("treats dropped scene links as absent while preserving valid links", () => {
  const identities = new Map<string, Binding["queryIdentity"]>([
    ["alternate", alternate],
  ]);
  expect(
    authorTimeAxis({ linkedSceneIds: ["missing", "alternate"] }, identities),
  ).toEqual({
    kind: "alternate",
    key: "A:worldline%3Aprime:layer%3Amanuscript",
  });
});

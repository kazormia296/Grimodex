import { expect, it } from "vitest";
import type { CodexEntryPhase } from "../../db/schema.js";
import { resolveCodexState } from "./phaseResolver.js";
import type { SceneTimeIndex } from "./context/sceneTimeIndex.js";

it("applies a hidden Phase to the author's state when the AI option is omitted", () => {
  const entry = {
    summary: "base summary",
    content: "base body",
    contextMode: "mentioned",
  };
  const hidden: CodexEntryPhase = {
    id: "secret",
    entryId: "entry",
    anchorNodeId: "s1",
    label: "secret label",
    summaryOverride: "secret summary",
    contentOverride: "secret body",
    contextModeOverride: "hidden",
    version: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const index: SceneTimeIndex = {
    readingOrder: new Map([["s1", 0]]),
    explicitStoryOrder: new Map(),
    inheritedStoryOrder: new Map(),
    liveSceneCount: 1,
    scheduledSceneCount: 0,
    revision: 0,
  };
  expect(
    resolveCodexState(
      entry,
      [hidden],
      new Map([
        [
          hidden.id,
          [{ phaseId: hidden.id, definitionId: "name", value: "secret name" }],
        ],
      ]),
      new Map([["name", "base name"]]),
      { kind: "scene", sceneId: "s1" },
      index,
      "reading",
    ),
  ).toMatchObject({
    summary: "secret summary",
    content: "secret body",
    contextMode: "hidden",
    detailValues: new Map([["name", "secret name"]]),
    appliedPhaseIds: ["secret"],
    activePhaseId: "secret",
    activePhaseLabel: "secret label",
  });
});

import { expect, it } from "vitest";
import type { CodexEntryPhase } from "../../../db/schema.js";
import { decideCodexAiVisibility } from "./codexAiVisibility.js";
import { resolveCodexContexts } from "./resolvedCodexContext.js";
import type { SceneTimeIndex } from "./sceneTimeIndex.js";

const entry = {
  id: "alto",
  summary: "base summary",
  content: "base body",
  contextMode: "hidden",
};

const hidden: CodexEntryPhase = {
  id: "secret",
  entryId: entry.id,
  anchorNodeId: "s2",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  label: "secret label",
  contextModeOverride: "hidden",
  summaryOverride: "secret summary",
  contentOverride: "secret body",
  version: 0,
};

const textOnly: CodexEntryPhase = {
  ...hidden,
  id: "text",
  anchorNodeId: "s3",
  label: "text change",
  contextModeOverride: null,
  summaryOverride: "public summary",
  contentOverride: null,
};

const release: CodexEntryPhase = {
  ...hidden,
  id: "release",
  anchorNodeId: "s4",
  label: "release label",
  contextModeOverride: "always",
  summaryOverride: null,
  contentOverride: null,
};

const sceneTimeIndex: SceneTimeIndex = {
  readingOrder: new Map([
    ["s2", 0],
    ["s3", 1],
    ["s4", 2],
  ]),
  explicitStoryOrder: new Map(),
  inheritedStoryOrder: new Map(),
  liveSceneCount: 3,
  scheduledSceneCount: 0,
  revision: 0,
};

it("R12: releases the NULL-mode summary and base body without inheriting the hidden body", () => {
  const result = decideCodexAiVisibility({
    entries: [entry],
    phases: [hidden, textOnly, release],
    sceneId: "s4",
    sceneTimeIndex,
    resolutionMode: { kind: "resolved", mode: "reading" },
  });
  expect(result.texts.get(entry.id)).toEqual({
    summary: "public summary",
    content: "base body",
    released: true,
    mode: "always",
  });
});

it("keeps the public active Phase and omits a later hidden Phase at latest", () => {
  const result = resolveCodexContexts({
    entries: [{ ...entry, contextMode: "always" }],
    phases: [
      { ...textOnly, anchorNodeId: "s2" },
      { ...hidden, anchorNodeId: "s4" },
    ],
    anchor: { kind: "latest" },
    sceneTimeIndex,
    resolutionMode: "reading",
  });
  expect(result.resolvedById.get(entry.id)).toMatchObject({
    summary: "public summary",
    content: "base body",
    contextMode: "always",
    appliedPhaseIds: ["text"],
    activePhaseId: "text",
    activePhaseLabel: "text change",
  });
});

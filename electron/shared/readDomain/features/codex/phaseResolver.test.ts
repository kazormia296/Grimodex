import { expect, it } from "vitest";
import { summaryDocFromPlain } from "../../../summaryDocument.js";
import type { CodexEntryPhase } from "../../db/schema.js";
import {
  resolveApplicablePhases,
  resolvePhaseEditState,
} from "./context/resolveApplicablePhases.js";
import type { SceneTimeIndex } from "./context/sceneTimeIndex.js";
import {
  computePhaseExposureBreakdown,
  formatTimelineContext,
  resolveCodexState,
} from "./phaseResolver.js";

const index: SceneTimeIndex = {
  readingOrder: new Map([["s1", 0]]),
  explicitStoryOrder: new Map(),
  inheritedStoryOrder: new Map(),
  liveSceneCount: 1,
  scheduledSceneCount: 0,
  revision: 0,
};
const anchor = { kind: "scene", sceneId: "s1" } as const;
const phase: CodexEntryPhase = {
  id: "phase",
  entryId: "entry",
  anchorNodeId: "s1",
  label: "テスト",
  summaryOverride: null,
  contentOverride: null,
  contextModeOverride: null,
  version: 0,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
const base = {
  summary: summaryDocFromPlain("テストの概要"),
  content: "",
  contextMode: "mentioned",
};

const resolve = (phases: CodexEntryPhase[]) =>
  resolveCodexState(
    base,
    phases,
    new Map(),
    new Map(),
    anchor,
    index,
    "reading",
  );

it("applies tied phase ids in UTF-16 code-unit order on the legacy Map path", () => {
  const phases = ["a", "B", "é", "e"].map((id) => ({ ...phase, id }));
  const state = resolveCodexState(
    base,
    phases,
    new Map(),
    new Map(),
    anchor.sceneId,
    index.readingOrder,
  );

  expect(state.appliedPhaseIds).toEqual(["B", "a", "e", "é"]);
});

it("reads the Base summary as text when the Phase inherits it", () => {
  expect(resolve([phase]).summary).toBe("テストの概要");
});

it("reads document, plain and empty Phase overrides as text", () => {
  const overrideCases = [
    [summaryDocFromPlain("一行目\n二行目"), "一行目\n二行目"],
    ["一行目", "一行目"],
    ["", ""],
    [summaryDocFromPlain(""), ""],
  ] as const;
  for (const [summaryOverride, expected] of overrideCases) {
    expect(resolve([{ ...phase, summaryOverride }]).summary).toBe(expected);
  }
});

it("counts the plain lengths of the visible Base and Phase summaries", () => {
  const input = {
    baseSummary: resolve([]).summary,
    baseContextMode: "mentioned",
  };
  expect(
    computePhaseExposureBreakdown({ ...input, phases: [] })
      .maxAiVisibleSummaryChars,
  ).toBe("テストの概要".length);
  const plain = "一行目\n二行目";
  expect(
    computePhaseExposureBreakdown({
      ...input,
      phases: [{ ...phase, summaryOverride: summaryDocFromPlain(plain) }],
    }).maxAiVisibleSummaryChars,
  ).toBe(plain.length);
});

it("formats a stored Phase summary as text in the timeline", () => {
  const summaryOverride = summaryDocFromPlain("一行目\n二行目");
  expect(
    formatTimelineContext(
      { ...base, name: "項目", type: "lore" },
      [{ label: phase.label, anchorTitle: "場面", summaryOverride }],
      resolve([]),
    ),
  ).toContain("- [テスト] @ 場面: 一行目\n二行目");
});

it("keeps the stored Base and override documents for editing", () => {
  const edit = (summaryOverride: string | null) =>
    resolvePhaseEditState(
      resolveApplicablePhases({
        phases: [{ ...phase, summaryOverride }],
        index,
        anchor,
        mode: "reading",
      }),
      base,
    );
  const storedOverride = summaryDocFromPlain("一行目");
  expect(edit(null).summary).toBe(base.summary);
  expect(edit(storedOverride).summary).toBe(storedOverride);
});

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
      anchor,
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

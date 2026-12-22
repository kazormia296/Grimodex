import { expect, it } from "vitest";
import {
  buildSystemPrompt,
  type BuildSystemPromptInput,
} from "../contextBuilder";
import {
  collectInjectionExposure,
  type InjectionExposureEvidence,
} from "./agentRunInjectionExposure";

const scene = { id: "", title: "", content: "" };
const contextEntry = (id: string) => ({
  id,
  name: id,
  type: "character",
  summary: "",
});
const basis = { entryVersion: 4, released: false, appliedPhases: [] };
const tightBudget = {
  contextWindow: 850,
  conversationTokens: 0,
  outputReservationTokens: 100,
};

function collect(
  input: BuildSystemPromptInput,
  evidence: Partial<InjectionExposureEvidence> = {},
) {
  const result = buildSystemPrompt(input);
  const exposure = collectInjectionExposure(
    {
      basis: new Map(),
      children: new Map(),
      referenceDetails: new Set(),
      read() {},
      ...evidence,
    },
    { input, result },
  );
  return { result, exposure };
}

it("予算で落ちた L4 と未採択の Map を記録しない", () => {
  const long = {
    ...contextEntry("予算で落ちる名前"),
    summary: "長い説明。".repeat(800),
  };
  const { result, exposure } = collect(
    {
      ...tightBudget,
      scene,
      codexEntries: [long],
      mapBoardMarkdown: "長い地図の辺。".repeat(500),
    },
    { basis: new Map([[long.id, basis]]), mapHasCodex: true },
  );
  expect(result.prompt).not.toContain(long.name);
  expect(result.prompt).not.toContain("長い地図の辺");
  expect(exposure).toEqual({ items: [], unrecorded: false });
});

it("切り詰められた FOCUS は対象の版を記録し、子孫は未記録扱いにする", () => {
  const first = "海底遺跡の見張りをする人".repeat(60);
  const second = "切り捨てられる子の名前";
  const focus = {
    ...contextEntry("focus"),
    childrenContext: `  - ${first}\n  - ${second}`,
  };
  const { result, exposure } = collect(
    { ...tightBudget, scene, focusSubject: { kind: "codex", entry: focus } },
    {
      basis: new Map([
        [focus.id, basis],
        ["first", basis],
        ["second", basis],
      ]),
      focusChildren: ["first", "second"],
    },
  );
  expect(result.trimmedLayers).toContain("FOCUS");
  expect(result.prompt).toContain(first.slice(0, 8));
  expect(result.prompt).not.toContain(second);
  expect(exposure).toEqual({
    items: [{ ...basis, entryId: focus.id }],
    unrecorded: true,
  });
});

it("切り詰められた L3 では Codex タブの版を記録しない", () => {
  const { result, exposure } = collect(
    {
      ...tightBudget,
      scene: { id: "scene", title: "場面", content: "長い原稿。".repeat(900) },
      activeTabContent: { type: "codex", title: "タブの人物", content: "" },
    },
    { basis: new Map([["tab", basis]]), activeTabId: "tab" },
  );
  expect(result.trimmedLayers).toContain("L3");
  expect(exposure).toEqual({ items: [], unrecorded: true });
});

it("原稿・指示・会話要約にある同名を Codex の注入に数えない", () => {
  const name = "原稿にもある名前";
  const { result, exposure } = collect(
    {
      scene: { id: "scene", title: "場面", content: name },
      commandInstruction: name,
      conversationSummary: name,
    },
    { basis: new Map([["author-text", basis]]) },
  );
  expect(result.prompt).toContain(name);
  expect(exposure).toEqual({ items: [], unrecorded: false });
});

it("項目または適用 Phase の版が欠けたらその項目を記録しない", () => {
  const entries = ["known", "unknown", "phase-missing"].map(contextEntry);
  const { exposure } = collect(
    { scene, codexEntries: entries },
    {
      basis: new Map([
        ["known", basis],
        [
          "phase-missing",
          {
            ...basis,
            appliedPhases: [{ phaseId: "phase", phaseVersion: undefined }],
          },
        ],
      ]),
    },
  );
  expect(exposure).toEqual({
    items: [{ ...basis, entryId: "known" }],
    unrecorded: true,
  });
});

it("4096 項目と 512 Phase を上限にして超過を記録する", () => {
  const codexEntries = Array.from({ length: 4097 }, (_, index) =>
    contextEntry(`item-${index}`),
  );
  const appliedPhases = Array.from({ length: 513 }, (_, phaseVersion) => ({
    phaseId: `phase-${phaseVersion}`,
    phaseVersion,
  }));
  const { exposure } = collect(
    { scene, codexEntries },
    {
      basis: new Map(
        codexEntries.map(({ id }, index) => [
          id,
          index === 0 ? { ...basis, appliedPhases } : basis,
        ]),
      ),
    },
  );
  expect(exposure.items).toHaveLength(4096);
  expect(
    exposure.items.find(({ entryId }) => entryId === "item-0")?.appliedPhases,
  ).toHaveLength(512);
  expect(exposure.unrecorded).toBe(true);
});

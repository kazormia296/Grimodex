// @vitest-environment happy-dom
/**
 * Phase の本文の詳細欄（DetailsTab → 実物の CodexContentEditor）が、記法を落とさず、
 * 読めない本文を上書きしないことを固定する。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import type { CodexEntry } from "../api";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import { DetailsTab } from "./DetailsTab";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  NOTATION_DOC,
  TYPED,
  UNREADABLE_DOC,
  normalizeDoc,
  savedDoc,
} from "@/test-utils/detailNotationFixture";

const h = vi.hoisted(() => ({ editors: [] as unknown[] }));

vi.mock("@tiptap/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tiptap/react")>();
  return {
    ...actual,
    useEditor: (config: never, deps?: never) => {
      const editor = actual.useEditor(config, deps);
      if (editor && !h.editors.includes(editor)) h.editors.push(editor);
      return editor;
    },
  };
});

vi.mock("@/features/timelapse/recorder", () => ({
  recordChangeEvent: vi.fn(),
  breakTimelapseDocumentCapture: vi.fn(),
  isTimelapseReplacementFenceActiveForDocument: vi.fn(() => false),
  subscribeTimelapseReplacementFence: vi.fn(() => () => {}),
}));

vi.mock("@/features/editor/useCodexHighlight", () => ({
  useCodexHighlight: vi.fn(),
}));
vi.mock("@/features/editor/CodexPopover", () => ({
  CodexPopover: () => null,
}));
vi.mock("./DetailsSection", () => ({ DetailsSection: () => null }));
vi.mock("./PhaseIndicator", () => ({ PhaseIndicator: () => null }));
vi.mock("@/features/editor/ExternalEditConflictBanner", () => ({
  ExternalEditConflictBanner: () => null,
}));

const state = vi.hoisted(() => ({
  phase: {} as Record<string, unknown>,
  phaseState: {} as Record<string, unknown> & {
    updatePhase: ReturnType<typeof vi.fn>;
  },
}));

vi.mock("../phaseApi", () => ({
  getPhase: async (id: string) =>
    id === state.phase.id ? state.phase : undefined,
}));

vi.mock("../phaseStore", () => ({
  clearUnverifiedPhaseList: () => undefined,
  hasUnverifiedPhaseList: () => false,
  usePhaseStore: Object.assign(
    (selector: (value: unknown) => unknown) => selector(state.phaseState),
    { getState: () => state.phaseState },
  ),
}));

vi.mock("../codexStore", () => {
  const codexState = {
    entries: [],
    selectedEntry: null,
    completionTargets: [],
    previewPhaseByEntry: {},
    setPreviewPhase: () => {},
  };
  return {
    useCodexStore: Object.assign(
      (selector: (value: unknown) => unknown) => selector(codexState),
      { getState: () => codexState, subscribe: () => () => {} },
    ),
  };
});

vi.mock("@/features/tree/treeStore", () => {
  const treeState = { activeSceneId: "scene-1", nodes: [] };
  return {
    useTreeStore: Object.assign(
      (selector: (value: unknown) => unknown) => selector(treeState),
      { getState: () => treeState, subscribe: () => () => {} },
    ),
  };
});

const entry: CodexEntry = {
  id: "entry-1",
  projectId: "project-1",
  parentId: null,
  type: "character",
  name: "Alice",
  summary: "Base summary",
  content: '{"type":"doc","content":[]}',
  icon: null,
  aliases: null,
  excludedAliases: null,
  readings: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: null,
  version: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function setPhaseContent(contentOverride: string) {
  const phase = {
    id: "phase-1",
    entryId: "entry-1",
    label: "Phase",
    anchorNodeId: "scene-1",
    summaryOverride: null,
    contentOverride,
    contextModeOverride: null,
    version: 3,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  state.phase = phase;
  state.phaseState = {
    phasesByEntry: { "entry-1": [phase] },
    detailOverrides: {},
    sceneTimeIndex: buildSceneTimeIndex([
      {
        id: "scene-1",
        projectId: "project-1",
        parentId: null,
        nodeType: "scene" as const,
        title: "Scene",
        synopsis: null,
        intent: null,
        sortOrder: "a0",
        status: null,
        storyTimeOrder: null,
        storyTimeLabel: null,
        povCharacterId: null,
        locationId: null,
        charCount: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ]),
    resolutionMode: "reading",
    updatePhase: vi.fn(async () => ({ ...phase, version: 4 })),
    loadPhasesForEntry: vi.fn(async () => {}),
  };
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

async function openAndType(contentOverride: string) {
  setPhaseContent(contentOverride);
  const onContentChange = vi.fn();
  render(
    <DetailsTab
      entry={entry}
      summaryOwner={{ projectId: entry.projectId, workspace: null }}
      draftContextModeRef={{ current: entry.contextMode }}
      summary={entry.summary ?? ""}
      onSummaryChange={vi.fn()}
      onContentChange={onContentChange}
    />,
  );
  await settle();
  const editor = h.editors.at(-1) as Editor;
  act(() => {
    editor.commands.insertContentAt(1, TYPED);
  });
  await act(async () => {
    await flushAllAutoSaves();
  });
  return { editor, onContentChange };
}

const savedContentOverrides = () =>
  state.phaseState.updatePhase.mock.calls
    .map((call) => (call[1] as { contentOverride?: string }).contentOverride)
    .filter((value): value is string => value !== undefined);

beforeEach(() => {
  h.editors.length = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  discardAllAutoSaves();
  useEditorSessionStore.getState().resetForProject();
  vi.restoreAllMocks();
});

describe("Phase の本文の記法と守り", () => {
  it("全記法を含む本文を開いて打っても、Phase の保存に元の内容が残る", async () => {
    const { onContentChange } = await openAndType(JSON.stringify(NOTATION_DOC));

    expect(onContentChange).not.toHaveBeenCalled();
    expect(savedContentOverrides()).toHaveLength(1);
    expect(savedDoc(savedContentOverrides()[0])).toEqual(
      normalizeDoc(NOTATION_DOC),
    );
  });

  it("読めない本文は Phase に保存しない", async () => {
    const { editor, onContentChange } = await openAndType(
      JSON.stringify(UNREADABLE_DOC),
    );

    expect(onContentChange).not.toHaveBeenCalled();
    expect(savedContentOverrides()).toEqual([]);
    expect(editor.isEditable).toBe(false);
  });
});

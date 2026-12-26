// @vitest-environment happy-dom
/**
 * Phase の本文の詳細欄（DetailsTab → 実物の CodexContentEditor）が、記法を落とさず、
 * 読めない本文を上書きしないことを固定する。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import i18next from "@/lib/i18n";
import type { Editor } from "@tiptap/core";
import type { CodexEntry } from "../api";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import { DetailsTab } from "./DetailsTab";
import { summaryDraftFromPlain } from "./summaryDraft";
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

function setPhaseContent(contentOverride: string | null) {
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

const body = () => h.editors.at(-1) as Editor;
const field = () => document.querySelector("textarea")!;
const flush = () =>
  act(async () => {
    await flushAllAutoSaves();
  });
const notice = () =>
  screen.queryByRole("dialog", { name: i18next.t("phase.copyNotice") });
const choose = (action: "copy" | "empty" | "cancel") =>
  fireEvent.click(screen.getByText(i18next.t(`phase.${action}Action`)));

function inheritedFields() {
  setPhaseContent(null);
  const hidden = {
    ...state.phase,
    id: "a",
    contextModeOverride: "hidden",
    summaryOverride: "前の概要",
    contentOverride: "前の本文",
  };
  state.phaseState.phasesByEntry = { [entry.id]: [hidden, state.phase] };
  const tab = () => (
    <DetailsTab
      entry={{ ...entry, contextMode: "hidden" }}
      summaryOwner={{ projectId: entry.projectId, workspace: null }}
      draftContextModeRef={{ current: "hidden" }}
      summary={summaryDraftFromPlain("base")}
      onSummaryChange={vi.fn()}
      onContentChange={vi.fn()}
    />
  );
  const view = render(tab());
  return { hidden, refresh: () => view.rerender(tab()), unmount: view.unmount };
}

describe("時期の本文と概要の書き始め", () => {
  it.each(["copy", "empty", "cancel"] as const)(
    "本文の選択: %s",
    async (action) => {
      const { unmount } = inheritedFields();
      await settle();
      expect(body().getText()).toBe("前の本文");
      expect(body().isEditable).toBe(false);
      fireEvent.click(body().view.dom);
      expect(notice()).toBeInTheDocument();
      await flush();
      expect(state.phaseState.updatePhase).not.toHaveBeenCalled();
      choose(action);
      await settle();
      if (action !== "cancel")
        expect(document.activeElement).toBe(body().view.dom);
      expect(body().isEditable).toBe(action !== "cancel");
      expect(body().getText()).toBe(action === "empty" ? "" : "前の本文");
      unmount();
      await flush();
      const saved = savedContentOverrides();
      if (action === "cancel") expect(saved).toEqual([]);
      else if (action === "copy") expect(saved).toEqual(["前の本文"]);
      else {
        expect(saved).toHaveLength(1);
        expect(saved[0]).toEqual(expect.any(String));
        expect(saved[0]).not.toContain("前の本文");
      }
    },
  );

  it.each(["copy", "empty", "cancel"] as const)(
    "概要の選択: %s",
    async (action) => {
      const { unmount } = inheritedFields();
      const summary = field();
      expect(summary.readOnly).toBe(true);
      fireEvent.focus(summary);
      expect(notice()).toBeNull();
      fireEvent.keyDown(summary, { key: "a" });
      expect(notice()).toBeInTheDocument();
      fireEvent.change(summary, { target: { value: "未選択" } });
      await flush();
      expect(state.phaseState.updatePhase).not.toHaveBeenCalled();
      choose(action);
      await settle();
      if (action !== "cancel") expect(document.activeElement).toBe(field());
      expect(field().readOnly).toBe(action === "cancel");
      expect(field().value).toBe(action === "empty" ? "" : "前の概要");
      unmount();
      await flush();
      if (action === "cancel")
        expect(state.phaseState.updatePhase).not.toHaveBeenCalled();
      else
        expect(state.phaseState.updatePhase).toHaveBeenCalledWith(
          "phase-1",
          {
            summaryOverride: action === "empty" ? "" : "前の概要",
          },
          expect.anything(),
        );
    },
  );

  it("概要の変換中に本文の選択を求めると、確定後に開き、確定した字だけを一度保存する", async () => {
    const { hidden, refresh } = inheritedFields();
    state.phase.summaryOverride = "概要";
    state.phaseState.phasesByEntry = { [entry.id]: [hidden, state.phase] };
    refresh();
    await settle();
    const summary = field();
    expect(summary.readOnly).toBe(false);
    summary.focus();
    fireEvent.compositionStart(summary);
    fireEvent.change(summary, { target: { value: "概要かん" } });
    fireEvent.click(body().view.dom);
    expect(notice()).toBeNull();
    expect(document.activeElement).toBe(summary);
    expect(summary.value).toBe("概要かん");
    fireEvent.change(summary, { target: { value: "概要漢" } });
    fireEvent.compositionEnd(summary, { data: "漢" });
    expect(notice()).toBeInTheDocument();
    choose("cancel");
    await flush();
    expect(field().value).toBe("概要漢");
    expect(state.phaseState.updatePhase).toHaveBeenCalledTimes(1);
    expect(state.phaseState.updatePhase).toHaveBeenCalledWith(
      "phase-1",
      { summaryOverride: "概要漢" },
      expect.anything(),
    );
  });

  it("選ぶ前の変換・本文操作・時期の切替では、どちらの欄にも書かない", async () => {
    const { hidden, refresh, unmount } = inheritedFields();
    await settle();
    for (const input of [field(), body().view.dom]) {
      fireEvent.compositionStart(input);
      expect(notice()).toBeNull();
      fireEvent.compositionEnd(input);
    }
    act(() => {
      body().commands.insertContentAt(1, "甲");
    });
    expect(body().getText()).toBe("前の本文");
    fireEvent.click(body().view.dom);
    expect(notice()).toBeInTheDocument();
    state.phaseState.phasesByEntry = {
      [entry.id]: [hidden, { ...state.phase, id: "phase-2" }],
    };
    refresh();
    expect(notice()).toBeNull();
    fireEvent.click(field());
    expect(notice()).toBeInTheDocument();
    unmount();
    await flush();
    expect(state.phaseState.updatePhase).not.toHaveBeenCalled();
  });

  it("両欄の空の上書きがある間は尋ねず、外した欄だけで選び直す", async () => {
    const { hidden, refresh } = inheritedFields();
    const saved = {
      ...state.phase,
      summaryOverride: "",
      contentOverride: "{}",
    };
    state.phaseState.phasesByEntry = { [entry.id]: [hidden, saved] };
    refresh();
    await settle();
    expect(field().value).toBe("");
    expect(body().getText()).toBe("");
    fireEvent.focus(field());
    fireEvent.click(body().view.dom);
    expect(notice()).toBeNull();
    state.phaseState.phasesByEntry = {
      [entry.id]: [hidden, { ...saved, summaryOverride: null }],
    };
    refresh();
    fireEvent.click(field());
    expect(notice()).toBeInTheDocument();
    choose("cancel");
    expect(body().isEditable).toBe(true);
    state.phaseState.phasesByEntry = { [entry.id]: [hidden, state.phase] };
    refresh();
    await settle();
    fireEvent.click(body().view.dom);
    expect(notice()).toBeInTheDocument();
    choose("cancel");
    await flush();
    expect(state.phaseState.updatePhase).not.toHaveBeenCalled();
  });

  it("空から始めた欄は履歴を分け、戻して打っても新しい文だけを保存する", async () => {
    inheritedFields();
    await settle();
    const summary = field();
    fireEvent.click(summary);
    choose("empty");
    expect(field()).not.toBe(summary);
    fireEvent.keyDown(field(), { key: "z", ctrlKey: true });
    fireEvent.change(field(), { target: { value: field().value + "甲" } });
    fireEvent.click(body().view.dom);
    choose("empty");
    await settle();
    act(() => {
      body().commands.undo();
      body().commands.insertContentAt(1, "乙");
    });
    await flush();
    expect(state.phaseState.updatePhase).toHaveBeenCalledWith(
      "phase-1",
      { summaryOverride: "甲" },
      expect.anything(),
    );
    expect(savedContentOverrides().at(-1)).toContain("乙");
    expect(savedContentOverrides().at(-1)).not.toContain("前の本文");
  });

  it("時期の並びが変わると欄ごとに表示と選択を入れ替える", async () => {
    const { hidden, refresh } = inheritedFields();
    const visible = {
      ...hidden,
      id: "b",
      contextModeOverride: null,
      summaryOverride: "公開",
      contentOverride: null,
    };
    const early = "2025-12-01T00:00:00Z";
    const late = "2025-12-31T00:00:00Z";
    state.phaseState.phasesByEntry = {
      [entry.id]: [
        { ...visible, createdAt: early },
        { ...hidden, createdAt: late },
        state.phase,
      ],
    };
    refresh();
    await settle();
    fireEvent.click(field());
    expect(notice()).toBeInTheDocument();
    state.phaseState.phasesByEntry = {
      [entry.id]: [
        { ...visible, createdAt: late },
        { ...hidden, createdAt: early },
        state.phase,
      ],
    };
    refresh();
    expect(notice()).toBeNull();
    expect(field().value).toBe("公開");
    expect(field().readOnly).toBe(false);
    expect(body().isEditable).toBe(false);
    state.phaseState.phasesByEntry = {
      [entry.id]: [
        { ...visible, contentOverride: "新しい本文" },
        hidden,
        state.phase,
      ],
    };
    refresh();
    await settle();
    expect(body().getText()).toBe("新しい本文");
    expect(body().isEditable).toBe(true);
    fireEvent.change(field(), { target: { value: field().value + "甲" } });
    await flush();
    expect(state.phaseState.updatePhase).toHaveBeenCalledWith(
      "phase-1",
      { summaryOverride: "公開甲" },
      expect.anything(),
    );
  });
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

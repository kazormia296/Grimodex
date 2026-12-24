// @vitest-environment happy-dom
/**
 * カスタム詳細の欄と調査メモは、中央の記法が入る経路が無いので素の欄のままにする。
 * 呼び手（実物の部品と実物の TipTap）で固定する。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { DetailsSection } from "./DetailsSection";
import { ResearchTab } from "./ResearchTab";
import type { CodexEntry } from "@/features/codex/api";
import {
  listDefinitionsByType,
  listValuesByEntry,
} from "@/features/codex/detailApi";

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
vi.mock("@/features/codex/detailApi", () => ({
  listDefinitionsByType: vi.fn(),
  listValuesByEntry: vi.fn(),
  upsertValue: vi.fn(),
  updateDefinition: vi.fn(),
}));
vi.mock("@/features/codex/phaseStore", () => {
  const state = {
    detailOverrides: {},
    upsertDetailOverride: vi.fn(),
    deleteDetailOverride: vi.fn(),
  };
  return {
    clearUnverifiedPhaseList: () => undefined,
    hasUnverifiedPhaseList: () => false,
    usePhaseStore: Object.assign(
      (selector: (value: typeof state) => unknown) => selector(state),
      { getState: () => state },
    ),
  };
});

const entry: CodexEntry = {
  id: "entry-1",
  projectId: "proj-1",
  parentId: null,
  type: "character",
  name: "アリス",
  summary: "主人公",
  content: "{}",
  icon: null,
  aliases: "[]",
  excludedAliases: "[]",
  readings: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: null,
  version: 0,
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
};

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

function expectBasic() {
  const editor = h.editors.at(-1) as Editor;
  expect(editor.schema.nodes.ruby).toBeUndefined();
  expect(editor.schema.nodes.table).toBeUndefined();
  expect(editor.extensionManager.extensions.map((e) => e.name)).not.toContain(
    "aozoraInputRules",
  );
}

beforeEach(() => {
  h.editors.length = 0;
});

describe("素の欄の呼び手", () => {
  it("調査メモ", async () => {
    render(<ResearchTab notes="" onNotesChange={() => {}} />);
    await settle();

    expect(h.editors.length).toBeGreaterThan(0);
    expectBasic();
  });

  it("カスタム詳細の欄", async () => {
    const definition = {
      id: "d1",
      projectId: "proj-1",
      typeSlug: "character",
      name: "経歴",
      fieldType: "text",
      fieldConfig: null,
      sortOrder: 0,
      includeInContext: 0,
      version: 0,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    };
    vi.mocked(listDefinitionsByType).mockResolvedValue([definition]);
    vi.mocked(listValuesByEntry).mockResolvedValue([]);
    render(<DetailsSection entry={entry} />);
    await settle();

    expect(h.editors.length).toBeGreaterThan(0);
    expectBasic();
  });
});

// @vitest-environment happy-dom
/**
 * 年表の出来事の詳細欄（実物の部品の経路）が、記法を落とさず、読めない本文を
 * 上書きしないことを固定する。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { ChronicleDetailField } from "./ChronicleDetailField";
import type { EventRow } from "./api";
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

function eventRow(detail: string): EventRow {
  return {
    id: "ev1",
    projectId: "p1",
    title: "出来事A",
    note: null,
    detail,
    ordinal: "a0",
    primaryCodexId: null,
    laneGroup: null,
    locationCodexId: null,
    startTime: null,
    endTime: null,
    startMinute: null,
    endMinute: null,
    startGranularity: "none",
    endGranularity: "none",
    precision: "exact",
    kind: "generic",
    revealSceneId: null,
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as EventRow;
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

async function openAndType(detail: string) {
  const onPatchDetail = vi.fn(async (_detail: string, version: number) => ({
    version: version + 1,
  }));
  render(
    <ChronicleDetailField
      event={eventRow(detail)}
      onPatchDetail={onPatchDetail}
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
  return { editor, onPatchDetail };
}

beforeEach(() => {
  h.editors.length = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  discardAllAutoSaves();
  useEditorSessionStore.getState().resetForProject();
  vi.restoreAllMocks();
});

describe("年表の詳細欄の記法と守り", () => {
  it("全記法を含む詳細を開いて打っても、保存される値に元の内容が残る", async () => {
    const { onPatchDetail } = await openAndType(JSON.stringify(NOTATION_DOC));

    expect(onPatchDetail).toHaveBeenCalledTimes(1);
    expect(savedDoc(onPatchDetail.mock.calls[0][0])).toEqual(
      normalizeDoc(NOTATION_DOC),
    );
  });

  it("読めない詳細は保存しない", async () => {
    const { editor, onPatchDetail } = await openAndType(
      JSON.stringify(UNREADABLE_DOC),
    );

    expect(onPatchDetail).not.toHaveBeenCalled();
    expect(editor.isEditable).toBe(false);
  });

  it("平文の詳細は空にならず、打っても消えない", async () => {
    const { onPatchDetail } = await openAndType("平文で残っていた詳細");

    expect(onPatchDetail.mock.calls.at(-1)?.[0]).toContain(
      "平文で残っていた詳細",
    );
  });
});

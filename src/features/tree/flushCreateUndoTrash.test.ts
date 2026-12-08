// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTrashBinCapturePlugin,
  META_ORIGIN,
} from "@/features/editor/TrashBinCapturePlugin";
import { createTrashItem } from "@/features/trash-bin/api";
import {
  _resetTrashBinLifecycleForTests,
  useTrashBinStore,
} from "@/features/trash-bin/trashBinStore";
import { flushCreateUndoTrash } from "./flushCreateUndoTrash";

vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "project-a",
}));

vi.mock("@/features/trash-bin/api", () => ({ createTrashItem: vi.fn() }));

describe("flushCreateUndoTrash", () => {
  let editor: Editor;

  beforeEach(() => {
    vi.useFakeTimers();
    useTrashBinStore.getState().resetForProject("project-a");
    editor = new Editor({ extensions: [StarterKit], content: "<p>本文</p>" });
    editor.registerPlugin(createTrashBinCapturePlugin());
    editor.view.dispatch(
      editor.state.tr.setMeta(META_ORIGIN, { kind: "scene", id: "scene-a" }),
    );
    editor.view.dispatch(editor.state.tr.delete(1, 3));
  });

  afterEach(() => {
    editor.destroy();
    _resetTrashBinLifecycleForTests();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it("refuses while a matching fragment is still in the editor buffer", async () => {
    expect(useTrashBinStore.getState().pendingQueue).toEqual([]);

    await expect(
      flushCreateUndoTrash("project-a", "scene-b"),
    ).resolves.toBeUndefined();
    await expect(flushCreateUndoTrash("project-a", "scene-a")).rejects.toThrow(
      "Backspace fragment is still buffered",
    );
    expect(createTrashItem).not.toHaveBeenCalled();
  });

  it("flushes the matching queued fragment before the timer fires", async () => {
    vi.advanceTimersByTime(500);
    vi.mocked(createTrashItem).mockImplementation(async (data, options) => ({
      ...data,
      id: options.id!,
      charCount: options.charCount,
      isInteresting: options.isInteresting,
      deletedAt: "2026-01-01T00:00:00.000Z",
    }));

    await flushCreateUndoTrash("project-a", "scene-b");
    expect(createTrashItem).not.toHaveBeenCalled();
    await flushCreateUndoTrash("project-a", "scene-a");

    expect(createTrashItem).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        originSceneId: "scene-a",
        previewText: "本文",
      }),
      expect.objectContaining({ charCount: 2 }),
    );
    expect(useTrashBinStore.getState().pendingQueue).toEqual([]);
    expect(useTrashBinStore.getState().items.size).toBe(1);
  });

  it("keeps a queued fragment when its write fails", async () => {
    vi.advanceTimersByTime(500);
    vi.mocked(createTrashItem).mockRejectedValueOnce(new Error("write failed"));

    await expect(flushCreateUndoTrash("project-a", "scene-a")).rejects.toThrow(
      "pending Trash Bin captures failed",
    );
    expect(useTrashBinStore.getState().pendingQueue).toHaveLength(1);
  });
});

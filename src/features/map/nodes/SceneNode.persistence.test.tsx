// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReactFlow, type Node, type NodeTypes } from "@xyflow/react";
import {
  _resetQuiescenceParticipantsForTests,
  flushQuiescenceParticipants,
} from "@/application/lifecycle/quiescenceParticipants";
import {
  _resetPendingSynopsisSavesForTests,
  flushPendingSynopsisSaves,
  flushPendingSynopsisSavesForNode,
  hasPendingSynopsisSaveForNode,
  hasUnsavedOpenSynopsisForNode,
} from "@/features/editor/pendingSynopsisSaves";
import { SceneNode, type SceneNodeData } from "./SceneNode";

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const nodeTypes: NodeTypes = { scene: SceneNode };

function makeSceneNode(
  onSynopsisChange: (synopsis: string) => Promise<void>,
  onTitleChange: (title: string) => Promise<void> = vi
    .fn()
    .mockResolvedValue(undefined),
): Node {
  return {
    id: "scene:scene-1",
    type: "scene",
    position: { x: 20, y: 20 },
    data: {
      treeNodeId: "scene-1",
      title: "Scene title",
      synopsis: "Original synopsis",
      status: "draft",
      variant: "card",
      colorBy: "none",
      onTitleChange,
      onSynopsisChange,
    } satisfies SceneNodeData,
  };
}

function renderScene(
  onSynopsisChange: (synopsis: string) => Promise<void>,
  onTitleChange?: (title: string) => Promise<void>,
) {
  return render(
    <div style={{ width: 600, height: 400 }}>
      <ReactFlow
        nodes={[makeSceneNode(onSynopsisChange, onTitleChange)]}
        edges={[]}
        nodeTypes={nodeTypes}
      />
    </div>,
  );
}

describe("SceneNode synopsis persistence", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    _resetPendingSynopsisSavesForTests();
    _resetQuiescenceParticipantsForTests();
  });

  afterEach(async () => {
    await flushPendingSynopsisSaves().catch(() => {});
    _resetPendingSynopsisSavesForTests();
    _resetQuiescenceParticipantsForTests();
    vi.unstubAllGlobals();
  });

  it("keeps IME composition keys local and persists the title on strict flush", async () => {
    const onSynopsisChange = vi.fn().mockResolvedValue(undefined);
    const onTitleChange = vi.fn().mockResolvedValue(undefined);
    renderScene(onSynopsisChange, onTitleChange);

    fireEvent.doubleClick(await screen.findByText("Scene title"));
    const editor = await screen.findByDisplayValue("Scene title");
    fireEvent.change(editor, { target: { value: "変換中のシーン名" } });
    fireEvent.keyDown(editor, { key: "Enter", isComposing: true });
    fireEvent.keyDown(editor, { key: "Escape", isComposing: true });

    expect(onTitleChange).not.toHaveBeenCalled();
    expect(editor).toHaveValue("変換中のシーン名");

    await flushQuiescenceParticipants();
    expect(onTitleChange).toHaveBeenCalledOnce();
    expect(onTitleChange).toHaveBeenCalledWith("変換中のシーン名", {
      preexistingDraft: true,
    });
  });

  it("retains the title editor when strict persistence fails", async () => {
    const onSynopsisChange = vi.fn().mockResolvedValue(undefined);
    const onTitleChange = vi.fn().mockRejectedValue(new Error("disk full"));
    renderScene(onSynopsisChange, onTitleChange);

    fireEvent.doubleClick(await screen.findByText("Scene title"));
    const editor = await screen.findByDisplayValue("Scene title");
    fireEvent.change(editor, { target: { value: "Unsaved map title" } });

    await expect(flushQuiescenceParticipants()).rejects.toThrow(
      "One or more lifecycle participants failed to flush",
    );
    expect(editor).toHaveValue("Unsaved map title");
    expect(onTitleChange).toHaveBeenCalledWith("Unsaved map title", {
      preexistingDraft: true,
    });
  });

  it("flushes the latest debounced synopsis when the node unmounts", async () => {
    const onSynopsisChange = vi.fn().mockResolvedValue(undefined);
    const view = renderScene(onSynopsisChange);

    fireEvent.doubleClick(await screen.findByText("Original synopsis"));
    const editor =
      await screen.findByPlaceholderText("このシーンで何が起きる？");
    fireEvent.change(editor, { target: { value: "Latest map synopsis" } });

    expect(onSynopsisChange).not.toHaveBeenCalled();
    await act(async () => {
      view.unmount();
      await flushPendingSynopsisSaves();
    });

    expect(onSynopsisChange).toHaveBeenCalledTimes(1);
    expect(onSynopsisChange).toHaveBeenCalledWith("Latest map synopsis");
  });

  it("保存できないあらすじは、欄を閉じた後は、開いている欄の物として数えない", async () => {
    const view = renderScene(vi.fn().mockRejectedValue(new Error("disk")));
    fireEvent.doubleClick(await screen.findByText("Original synopsis"));
    const editor =
      await screen.findByPlaceholderText("このシーンで何が起きる？");
    fireEvent.change(editor, { target: { value: "Unsaved synopsis" } });
    const save = () => flushPendingSynopsisSavesForNode("scene-1");
    await expect(save()).rejects.toThrow("disk");
    expect(hasUnsavedOpenSynopsisForNode("scene-1")).toBe(true);

    view.unmount();
    await expect(save()).rejects.toThrow("disk");
    expect(hasPendingSynopsisSaveForNode("scene-1")).toBe(true);
    expect(hasUnsavedOpenSynopsisForNode("scene-1")).toBe(false);
  });

  it("行が無くて書けなかったあらすじは、欄を開いたまま持つ", async () => {
    renderScene(vi.fn().mockResolvedValue(false));
    fireEvent.doubleClick(await screen.findByText("Original synopsis"));
    const placeholder = "このシーンで何が起きる？";
    fireEvent.change(await screen.findByPlaceholderText(placeholder), {
      target: { value: "Unsaved synopsis" },
    });
    await act(async () => {
      await expect(flushPendingSynopsisSaves()).rejects.toThrow();
    });
    expect(screen.getByPlaceholderText(placeholder)).toHaveValue(
      "Unsaved synopsis",
    );
    expect(hasUnsavedOpenSynopsisForNode("scene-1")).toBe(true);
  });

  it("閉じた後の再試行は、打つ前の値の時だけ書く", async () => {
    const onSynopsisChange = vi.fn().mockRejectedValue(new Error("disk"));
    const view = renderScene(onSynopsisChange);
    fireEvent.doubleClick(await screen.findByText("Original synopsis"));
    fireEvent.change(
      await screen.findByPlaceholderText("このシーンで何が起きる？"),
      { target: { value: "Unsaved synopsis" } },
    );
    view.unmount();
    for (let i = 0; i < 2; i++)
      await expect(flushPendingSynopsisSaves()).rejects.toThrow("disk");
    expect(onSynopsisChange.mock.calls.at(-1)).toEqual([
      "Unsaved synopsis",
      { expected: "Original synopsis" },
    ]);
  });

  describe("閉じた欄で保存できなかったあらすじがある時", () => {
    const edit = async () => {
      fireEvent.doubleClick(await screen.findByText("Original synopsis"));
      return screen.findByPlaceholderText("このシーンで何が起きる？");
    };
    const failed = vi.fn();
    beforeEach(async () => {
      failed.mockReset().mockRejectedValue(new Error("disk"));
      const view = renderScene(failed);
      fireEvent.change(await edit(), { target: { value: "Unsaved synopsis" } });
      view.unmount();
      await expect(flushPendingSynopsisSaves()).rejects.toThrow("disk");
      failed.mockClear();
    });

    it("次に開いた欄に見せ、何もせずに閉じれば書かずに持つ", async () => {
      const save = vi.fn().mockResolvedValue(undefined);
      const view = renderScene(save);
      expect(await edit()).toHaveValue("Unsaved synopsis");
      view.unmount();
      expect(save).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      expect(hasPendingSynopsisSaveForNode("scene-1")).toBe(true);
    });

    it("見せた文を変えて Escape を押しても、次に開いた欄に見せる", async () => {
      renderScene(vi.fn().mockResolvedValue(undefined));
      const field = await edit();
      fireEvent.change(field, { target: { value: "Next synopsis" } });
      fireEvent.keyDown(field, { key: "Escape" });
      expect(await edit()).toHaveValue("Unsaved synopsis");
    });

    it.each(["打つ", "入って出る"])(
      "見せた欄で%sと保存し、持たない",
      async (how) => {
        const save = vi.fn().mockResolvedValue(undefined);
        renderScene(save);
        const field = await edit();
        const value = how === "打つ" ? "Next synopsis" : "Unsaved synopsis";
        if (how === "打つ") fireEvent.change(field, { target: { value } });
        await act(async () => fireEvent.blur(field));
        expect(save.mock.calls).toEqual([
          how === "打つ" ? [value] : [value, { expected: "Original synopsis" }],
        ]);
        expect(hasPendingSynopsisSaveForNode("scene-1")).toBe(false);
        await expect(flushPendingSynopsisSaves()).resolves.toBeUndefined();
      },
    );
  });

  it("does not persist a cancelled synopsis draft", async () => {
    const onSynopsisChange = vi.fn().mockResolvedValue(undefined);
    const view = renderScene(onSynopsisChange);

    fireEvent.doubleClick(await screen.findByText("Original synopsis"));
    const editor =
      await screen.findByPlaceholderText("このシーンで何が起きる？");
    fireEvent.change(editor, { target: { value: "Cancelled map synopsis" } });
    fireEvent.keyDown(editor, { key: "Escape", code: "Escape" });

    await waitFor(() =>
      expect(
        screen.queryByPlaceholderText("このシーンで何が起きる？"),
      ).not.toBeInTheDocument(),
    );
    view.unmount();
    await flushPendingSynopsisSaves();

    expect(onSynopsisChange).not.toHaveBeenCalled();
  });

  it("does not commit or cancel a synopsis for IME composition keys", async () => {
    const onSynopsisChange = vi.fn().mockResolvedValue(undefined);
    const view = renderScene(onSynopsisChange);

    fireEvent.doubleClick(await screen.findByText("Original synopsis"));
    const editor =
      await screen.findByPlaceholderText("このシーンで何が起きる？");
    fireEvent.change(editor, { target: { value: "変換中の梗概" } });
    fireEvent.keyDown(editor, { key: "Escape", isComposing: true });
    fireEvent.keyDown(editor, {
      key: "Enter",
      ctrlKey: true,
      isComposing: true,
    });

    expect(editor).toHaveValue("変換中の梗概");
    expect(onSynopsisChange).not.toHaveBeenCalled();

    await act(async () => {
      view.unmount();
      await flushPendingSynopsisSaves();
    });
    expect(onSynopsisChange).toHaveBeenCalledWith("変換中の梗概");
  });
});

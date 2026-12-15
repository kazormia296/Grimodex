// @vitest-environment happy-dom
import {
  DndContext,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
} from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import * as api from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { SceneBeatNode } from "../SceneBeatNode";
import { UnplacedBeatItem } from "../UnplacedBeatItem";
import { useBeatDragDrop } from "../useBeatDragDrop";
import { editUnplacedBeatFromGrid } from "./editUnplacedBeatFromGrid";
import * as generation from "./generateBeatOnce";
import { useUnplacedBeatsStore, type UnplacedBeat } from "./unplacedBeatsStore";

vi.mock("@/components/ui/animated-dropdown", () => ({
  AnimatedDropdown: ({
    open,
    children,
  }: React.PropsWithChildren<{ open: boolean }>) => (open ? children : null),
}));

const store = useUnplacedBeatsStore.getState();
const original: UnplacedBeat = {
  id: "b2",
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [
    {
      type: "text",
      text: "元",
      marks: [{ type: "authorship", attrs: { source: "ai" } }],
    },
  ],
};

function placement(editor: Editor, action: string) {
  if (action === "ドラッグ") {
    const { result } = renderHook(() =>
      useBeatDragDrop({ editorRef: { current: editor }, nodeId: "other" }),
    );
    return () => {
      const [beat] = store.getBeats("s1");
      const active = {
        id: beat.id,
        data: { current: { beat, sceneId: "s1" } },
      };
      act(() => {
        result.current.onDragStart({ active } as unknown as DragStartEvent);
        result.current.onDragEnd({
          active,
          over: { id: "beat-editor-drop-zone" },
        } as unknown as DragEndEvent);
      });
    };
  }
  const menu = action === "末尾に配置" ? "place-at-end" : "place-and-generate";
  return () => {
    const view = render(
      <DndContext>
        <UnplacedBeatItem
          sceneId="s1"
          beat={store.getBeats("s1")[0]}
          mainEditor={editor}
          setMentionPopup={vi.fn()}
        />
      </DndContext>,
    );
    fireEvent.click(view.getByTestId("beat-item-menu-b2"));
    fireEvent.click(view.getByTestId(`beat-menu-${menu}-b2`));
    expect(view.queryByRole("menu")).toBeNull();
    view.unmount();
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  store.resetForProject();
  useTreeStore.setState(useTreeStore.getInitialState(), true);
});

describe.each(["末尾に配置", "配置して生成", "ドラッグ"])(
  "Grid 保存中の%s",
  (action) => {
    it.each(["失敗", "成功"])(
      "仮の文は配置せず、保存の%s後は配置できる",
      async (outcome) => {
        const editor = new Editor({
          extensions: [StarterKit, AuthorshipMark, SceneBeatNode],
          content: "<p>本文</p>",
        });
        const before = editor.getJSON();
        const place = placement(editor, action);
        const generate = vi
          .spyOn(generation, "generateBeatOnce")
          .mockResolvedValue();
        store.setBeats("s1", [original], "load");
        vi.spyOn(api, "loadSceneFull").mockResolvedValue({
          content: "",
          unplacedBeatsDoc: "[]",
          projectId: "p",
          version: 1,
        });
        const error = new Error("disk full");
        const draft = {
          ...original,
          content: [{ type: "text", text: "Grid" }],
        };
        vi.spyOn(api, "saveSceneBeatsOnly").mockImplementationOnce(async () => {
          // 指紋の照合で拒否されないよう、仮反映の後にドラッグも開始する。
          expect(store.getBeats("s1")).toEqual([draft]);
          place();
          expect.soft(editor.getJSON()).toEqual(before);
          expect.soft(store.getBeats("s1")).toEqual([draft]);
          expect.soft(generate).not.toHaveBeenCalled();
          if (outcome === "失敗") throw error;
          return {
            unplacedBeatPreview: '["Grid"]',
            unplacedBeatIds: ["b2"],
            contentVersion: 2,
            contentUpdatedAt: "2026-01-01T00:00:00.000Z",
          };
        });
        try {
          const saving = editUnplacedBeatFromGrid("s1", "b2", "Grid");
          if (outcome === "失敗") await expect(saving).rejects.toBe(error);
          else await saving;
          const saved = outcome === "失敗" ? original : draft;
          expect(store.getBeats("s1")).toEqual([saved]);
          place();
          const placed = editor
            .getJSON()
            .content?.find((node) => node.type === "sceneBeat");
          expect(placed).toMatchObject({
            attrs: { id: "b2" },
            content: saved.content,
          });
          expect(store.getBeats("s1")).toEqual([]);
          expect(generate).toHaveBeenCalledTimes(
            action === "配置して生成" ? 1 : 0,
          );
        } finally {
          editor.destroy();
        }
      },
    );
  },
);

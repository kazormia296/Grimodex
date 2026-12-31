// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { loadSceneContents } from "./api";
import { CONFIRMED_IN_EXISTING_DIALOG } from "./deleteConfirmGate";
import { ScenesPanel } from "./ScenesPanel";
import { TreeContextMenu } from "./TreeContextMenu";
import { useTreeStore, type TreeNodeData } from "./treeStore";

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  loadSceneContents: vi.fn(),
}));
const listEvents = vi.fn();
vi.mock("@/features/chronicle/api", () => ({
  listEvents: () => listEvents(),
}));
vi.mock("@/features/map/hooks/useAddToMapBoards", () => ({
  useAddToMapBoards: () => ({ boards: [] }),
}));
vi.mock("@/features/post-effect/lensStore", () => ({
  useLensStore: () => vi.fn(),
}));
vi.mock("./ScenesToolbar", () => ({ ScenesToolbar: () => null }));
vi.mock("./ScenesFilterBar", () => ({ ScenesFilterBar: () => null }));
vi.mock("./VirtualTree", () => ({
  VirtualTree: () => (
    <ContextMenu>
      <ContextMenuTrigger>行</ContextMenuTrigger>
      <TreeContextMenu
        node={useTreeStore.getState().nodes[0]}
        onStartRename={vi.fn()}
      />
    </ContextMenu>
  ),
}));

const scene = {
  id: "s1",
  projectId: "p1",
  parentId: null,
  nodeType: "scene",
  title: "一",
  sortOrder: "a0",
  charCount: 0,
  synopsis: null,
} as TreeNodeData;
const body = (...content: object[]) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content }],
  });
const ruby = body({ type: "ruby", attrs: { base: "橋", annotation: "はし" } });
const deleteNodes = vi.fn(async () => true);
const initial = useTreeStore.getState();

beforeEach(() => {
  listEvents.mockReset().mockResolvedValue([]);
  vi.mocked(loadSceneContents)
    .mockReset()
    .mockResolvedValue(new Map([[scene.id, ruby]]));
  deleteNodes.mockClear();
  useTreeStore.setState({
    projectId: scene.projectId,
    nodes: [scene],
    selectedIds: [scene.id],
    charCounts: { [scene.id]: 0 },
    nodePreviews: {},
    deleteNodes,
  });
});
afterEach(() => useTreeStore.setState(initial));

function openTree() {
  render(<ScenesPanel />);
  const tree = screen.getByText("行").closest<HTMLElement>('[tabindex="0"]')!;
  tree.focus();
  return () => fireEvent.keyDown(tree, { key: "Delete" });
}

describe("sidebar scene deletion", () => {
  it.each(["Delete", "context menu"])(
    "asks once for a ruby-only scene via %s",
    async (action) => {
      const pressDelete = openTree();
      if (action === "Delete") pressDelete();
      else {
        fireEvent.contextMenu(screen.getByText("行"));
        fireEvent.click(await screen.findByRole("menuitem", { name: /削除/ }));
      }
      expect(loadSceneContents).toHaveBeenCalledExactlyOnceWith([scene.id]);
      expect(await screen.findByRole("dialog")).toHaveTextContent(
        "1件のシーン",
      );
      expect(deleteNodes).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "削除する" }));
      expect(deleteNodes).toHaveBeenCalledExactlyOnceWith([scene.id], {
        confirmed: CONFIRMED_IN_EXISTING_DIALOG,
        projectId: scene.projectId,
      });
    },
  );

  it("reads zero-count descendants together and counts each non-empty scene once", async () => {
    const folder = { ...scene, id: "f", nodeType: "folder" as const };
    useTreeStore.setState({
      selectedIds: ["f", "s1"],
      nodes: [
        folder,
        { ...scene, parentId: "f" },
        { ...folder, id: "sub", parentId: "f", sortOrder: "a1" },
        { ...scene, id: "s2", parentId: "sub" },
        { ...scene, id: "s3", parentId: "sub", sortOrder: "a1" },
        { ...scene, id: "s4", parentId: "f", sortOrder: "a2", charCount: 1 },
        { ...scene, id: "outside" },
      ],
    });
    vi.mocked(loadSceneContents).mockResolvedValue(
      new Map([
        ["s1", ruby],
        ["s2", body()],
        ["s3", body({ type: "text", text: "文" })],
      ]),
    );
    openTree()();
    expect(loadSceneContents).toHaveBeenCalledExactlyOnceWith([
      "s1",
      "s2",
      "s3",
    ]);
    expect(await screen.findByRole("dialog")).toHaveTextContent("3件のシーン");
    expect(listEvents).toHaveBeenCalledTimes(1);
    expect(deleteNodes).not.toHaveBeenCalled();
  });

  it.each(["read error", "missing", "invalid JSON"])(
    "asks rather than skipping on %s",
    async (problem) => {
      if (problem === "read error")
        vi.mocked(loadSceneContents).mockRejectedValue(
          new Error("read failed"),
        );
      else
        vi.mocked(loadSceneContents).mockResolvedValue(
          problem === "missing" ? new Map() : new Map([[scene.id, "{"]]),
        );
      openTree()();
      expect(await screen.findByRole("dialog")).toHaveTextContent(
        "1件のシーン",
      );
      expect(deleteNodes).not.toHaveBeenCalled();
    },
  );

  it("confirms via the context menu a scene saved as empty whose live text is not empty", async () => {
    useTreeStore.setState({ charCounts: { [scene.id]: 2 } });
    render(<ScenesPanel />);
    fireEvent.contextMenu(screen.getByText("行"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /削除/ }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(deleteNodes).not.toHaveBeenCalled();
  });

  it("deletes a context-menu target saved with text straight through the gate, without a confirmation", async () => {
    const saved = { ...scene, charCount: 3 };
    useTreeStore.setState({ nodes: [saved], charCounts: { [scene.id]: 3 } });
    render(<ScenesPanel />);
    fireEvent.contextMenu(screen.getByText("行"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /削除/ }));
    await waitFor(() =>
      expect(deleteNodes).toHaveBeenCalledExactlyOnceWith([scene.id]),
    );
    expect(loadSceneContents).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("confirms via the context menu a scene saved with text that is now empty in the editor", async () => {
    useTreeStore.setState({
      nodes: [{ ...scene, charCount: 3 }],
      charCounts: { [scene.id]: 0 },
    });
    render(<ScenesPanel />);
    fireEvent.contextMenu(screen.getByText("行"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /削除/ }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(deleteNodes).not.toHaveBeenCalled();
  });

  it("counts a mixed selection by the scenes whose deletion would remove a body: text 1, ruby-only 1, empty 1 shows 2", async () => {
    const text = {
      ...scene,
      id: "t1",
      title: "文",
      charCount: 3,
    } as TreeNodeData;
    const rubyOnly = {
      ...scene,
      id: "r1",
      title: "ルビ",
      charCount: 0,
    } as TreeNodeData;
    const empty = {
      ...scene,
      id: "e1",
      title: "空",
      charCount: 0,
    } as TreeNodeData;
    vi.mocked(loadSceneContents).mockResolvedValue(
      new Map([
        [rubyOnly.id, ruby],
        [empty.id, body()],
      ]),
    );
    useTreeStore.setState({
      nodes: [text, rubyOnly, empty],
      selectedIds: [text.id, rubyOnly.id, empty.id],
      charCounts: { [text.id]: 3, [rubyOnly.id]: 0, [empty.id]: 0 },
    });
    render(<ScenesPanel />);
    fireEvent.contextMenu(screen.getByText("行"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /削除/ }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("2件のシーン");
    expect(deleteNodes).not.toHaveBeenCalled();
  });

  it("sends an empty scene to the ordinary gate just once on repeated Delete", async () => {
    vi.mocked(loadSceneContents).mockResolvedValue(
      new Map([[scene.id, body()]]),
    );
    const pressDelete = openTree();
    pressDelete();
    pressDelete();
    expect(deleteNodes).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(deleteNodes).toHaveBeenCalledExactlyOnceWith([scene.id]),
    );
    expect(loadSceneContents).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not delete an empty scene in a different project after the read", async () => {
    vi.mocked(loadSceneContents).mockResolvedValue(new Map([[scene.id, ""]]));
    const pressDelete = openTree();
    await act(async () => {
      pressDelete();
      useTreeStore.setState({ projectId: "other" });
    });
    expect(deleteNodes).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

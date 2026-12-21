// @vitest-environment happy-dom
/**
 * フォルダのメニュー 2 種（ドロップダウン・右クリック）の削除の確認。
 * メニュー部品は、選んだ項目をそのまま呼ぶ単純な部品に置き換える（Radix の開閉は別）。
 * 確認ダイアログ（DialogContent）は本物を使う。
 */
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => (
    <>{children}</>
  ),
  DropdownMenuContent: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuItem: ({
    children,
    onSelect,
  }: {
    children: ReactNode;
    onSelect?: () => void;
  }) => (
    <button type="button" onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => null,
}));

vi.mock("@/components/ui/context-menu", () => ({
  ContextMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ContextMenuTrigger: ({ children }: { children: ReactNode }) => (
    <>{children}</>
  ),
  ContextMenuContent: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  ContextMenuItem: ({
    children,
    onSelect,
  }: {
    children: ReactNode;
    onSelect?: () => void;
  }) => (
    <button type="button" onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
  ContextMenuSeparator: () => null,
}));

const listEventsMock = vi.fn();
vi.mock("@/features/chronicle/api", () => ({
  listEvents: (...args: unknown[]) => listEventsMock(...args),
}));

import { CONFIRMED_IN_EXISTING_DIALOG } from "@/features/tree/deleteConfirmGate";
import { useTreeStore } from "@/features/tree/treeStore";
import { isBlockingConfirmOpen } from "@/lib/blockingConfirm";
import { GridFolderMenu } from "./GridFolderMenu";
import { GridFolderCardContextMenu } from "./GridFolderCardContextMenu";

const originalDeleteNodes = useTreeStore.getState().deleteNodes;
let deleteNodesSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  listEventsMock.mockReset();
  deleteNodesSpy = vi.fn(async () => true);
  useTreeStore.setState({
    projectId: "proj-folder",
    nodes: [
      { id: "folder-f", parentId: null, nodeType: "folder", title: "第二章" },
      { id: "scene-f", parentId: "folder-f", nodeType: "scene", title: "場面" },
    ] as never,
    deleteNodes: deleteNodesSpy as never,
  });
});

afterEach(() => {
  useTreeStore.setState({ deleteNodes: originalDeleteNodes });
  document.body.innerHTML = "";
});

const menuProps = {
  folderId: "folder-f",
  isEmpty: false,
  isExpanded: true,
  onOpen: vi.fn(),
  onToggleCollapse: vi.fn(),
};

describe("folder kebab menu delete confirm (GridFolderMenu)", () => {
  it("counts, shows the count line with a blocking mark, and confirms through the token with the project", async () => {
    listEventsMock.mockResolvedValue([
      { id: "e1", authorRevealSceneId: "scene-f", revealSceneId: null },
      { id: "e2", authorRevealSceneId: null, revealSceneId: "folder-f" },
    ]);
    render(<GridFolderMenu {...menuProps} />);

    fireEvent.click(screen.getByRole("button", { name: "削除" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/2 件あります/)).toBeInTheDocument();
    expect(isBlockingConfirmOpen()).toBe(true);

    fireEvent.click(within(dialog).getByRole("button", { name: "削除" }));
    await waitFor(() => expect(deleteNodesSpy).toHaveBeenCalledTimes(1));
    expect(deleteNodesSpy).toHaveBeenCalledWith(["folder-f"], {
      confirmed: CONFIRMED_IN_EXISTING_DIALOG,
      projectId: "proj-folder",
    });
  });
});

describe("folder context menu delete confirm (GridFolderCardContextMenu)", () => {
  it("counts, shows the count line with a blocking mark, and confirms through the token with the project", async () => {
    listEventsMock.mockResolvedValue([
      { id: "e1", authorRevealSceneId: "scene-f", revealSceneId: null },
    ]);
    render(
      <GridFolderCardContextMenu {...menuProps}>
        <div>card</div>
      </GridFolderCardContextMenu>,
    );

    fireEvent.click(screen.getByRole("button", { name: "削除" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/1 件あります/)).toBeInTheDocument();
    expect(isBlockingConfirmOpen()).toBe(true);

    fireEvent.click(within(dialog).getByRole("button", { name: "削除" }));
    await waitFor(() => expect(deleteNodesSpy).toHaveBeenCalledTimes(1));
    expect(deleteNodesSpy).toHaveBeenCalledWith(["folder-f"], {
      confirmed: CONFIRMED_IN_EXISTING_DIALOG,
      projectId: "proj-folder",
    });
  });
});

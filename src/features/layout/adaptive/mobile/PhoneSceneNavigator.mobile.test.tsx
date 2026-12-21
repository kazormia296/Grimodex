// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { CONFIRMED_IN_EXISTING_DIALOG } from "@/features/tree/deleteConfirmGate";
import { useTreeStore } from "@/features/tree/treeStore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { PhoneSceneNavigator } from "./PhoneSceneNavigator";

const listEventsMock = vi.fn();
vi.mock("@/features/chronicle/api", () => ({
  listEvents: (...args: unknown[]) => listEventsMock(...args),
}));

function openDeleteMenu() {
  fireEvent.click(screen.getByRole("button", { name: "導入の操作" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "削除" }));
}

describe("PhoneSceneNavigator mobile actions", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("ja");
    listEventsMock.mockReset();
    useTreeStore.setState({ projectId: "proj-phone" });
  });

  afterEach(cleanup);

  it("creates documents and confirms destructive actions before dispatching them", async () => {
    listEventsMock.mockResolvedValue([]);
    const onCreateNode = vi.fn();
    const onSceneAction = vi.fn();
    render(
      <PhoneSceneNavigator
        scenes={[{ id: "s1", title: "導入" }]}
        onOpenScene={vi.fn()}
        onCreateNode={onCreateNode}
        onSceneAction={onSceneAction}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "追加" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "シーンを追加" }));
    expect(onCreateNode).toHaveBeenCalledWith("scene");

    openDeleteMenu();

    expect(onSceneAction).not.toHaveBeenCalled();
    // 件数を数えてから開くので、確認は非同期に現れる。
    expect(
      await screen.findByRole("alertdialog", {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    expect(onSceneAction).toHaveBeenCalledWith(
      "s1",
      "delete",
      CONFIRMED_IN_EXISTING_DIALOG,
      "proj-phone",
    );
  });

  it("drops a late count from an earlier request for the same scene", async () => {
    let finishFirst: (value: unknown[]) => void = () => {};
    listEventsMock
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishFirst = resolve;
        }),
      )
      .mockResolvedValueOnce([]);
    const onSceneAction = vi.fn();
    render(
      <PhoneSceneNavigator
        scenes={[{ id: "s1", title: "導入" }]}
        onOpenScene={vi.fn()}
        onCreateNode={vi.fn()}
        onSceneAction={onSceneAction}
      />,
    );

    // 一度目の要求は、年表を読んでいる間のまま。
    openDeleteMenu();
    await waitFor(() => expect(listEventsMock).toHaveBeenCalledTimes(1));
    // 二度目の要求（同じ場面）は先に返り、件数 0 で確認を開く。
    openDeleteMenu();
    expect(
      await screen.findByRole("alertdialog", {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    // 一度目の古い応答（件数 3）は、後から届いても反映しない。
    finishFirst([
      { id: "e1", authorRevealSceneId: "s1", revealSceneId: null },
      { id: "e2", authorRevealSceneId: "s1", revealSceneId: null },
      { id: "e3", authorRevealSceneId: "s1", revealSceneId: null },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText(/3 件あります/)).toBeNull();
    expect(onSceneAction).not.toHaveBeenCalled();
  });
});

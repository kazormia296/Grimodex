// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CONFIRMED_IN_EXISTING_DIALOG } from "@/features/tree/deleteConfirmGate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { PhoneSceneNavigator } from "./PhoneSceneNavigator";

describe("PhoneSceneNavigator mobile actions", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("ja");
  });

  afterEach(cleanup);

  it("creates documents and confirms destructive actions before dispatching them", async () => {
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

    fireEvent.click(screen.getByRole("button", { name: "導入の操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "削除" }));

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
      expect.any(String),
    );
  });
});

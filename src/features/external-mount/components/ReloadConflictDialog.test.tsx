// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useExternalRootStore } from "../externalRootStore";
import { ReloadConflictDialog } from "./ReloadConflictDialog";

const resolveReloadConflict = vi.hoisted(() => vi.fn());
vi.mock("../mountManager", () => ({ resolveReloadConflict }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const conflict = {
  sceneId: "scene-1",
  rootId: "root-1",
  relPath: "a.md",
  incomingContent: "external",
  incomingMtime: "2026-05-24T12:00:00.000Z",
};

describe("ReloadConflictDialog", () => {
  afterEach(() => {
    cleanup();
    useExternalRootStore.setState({ conflicts: [] });
  });

  it("答えるまで閉じず、2 つの選択にキーボードで届く", async () => {
    const user = userEvent.setup();
    useExternalRootStore.setState({ conflicts: [conflict] });
    render(<ReloadConflictDialog />);

    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(useExternalRootStore.getState().conflicts).toEqual([conflict]);
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();

    const keep = screen.getByRole("button", {
      name: "externalMount.keepLocal",
    });
    const reload = screen.getByRole("button", { name: "externalMount.reload" });
    expect(document.activeElement).toBe(keep);
    await user.tab();
    expect(document.activeElement).toBe(reload);
    await user.keyboard("{Enter}");
    expect(resolveReloadConflict).toHaveBeenCalledWith("reload");
    await user.tab();
    expect(document.activeElement).toBe(keep);
    await user.keyboard("{Enter}");
    expect(resolveReloadConflict).toHaveBeenCalledWith("keep-local");
  });
});

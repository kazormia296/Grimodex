// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CloseSaveFailureDialog } from "@/components/CloseSaveFailureDialog";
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
    expect(document.activeElement).toBe(
      screen.getByText("externalMount.conflictTitle"),
    );
    await user.tab();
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

  it("本文の入力中に開いても、Space・Enter・Escape・外側のクリックでは選ばれない", async () => {
    resolveReloadConflict.mockClear();
    const user = userEvent.setup();
    const { rerender } = render(
      <>
        <textarea aria-label="body" />
        <ReloadConflictDialog />
      </>,
    );
    const body = screen.getByRole("textbox", { name: "body" });
    await user.click(body);
    await user.type(body, "打っている文");
    useExternalRootStore.setState({ conflicts: [conflict] });
    rerender(
      <>
        <textarea aria-label="body" defaultValue="打っている文" />
        <ReloadConflictDialog />
      </>,
    );
    expect(document.activeElement).toBe(
      screen.getByText("externalMount.conflictTitle"),
    );
    expect(body).toHaveValue("打っている文");
    await user.keyboard(" {Enter}");
    await user.keyboard("{Escape}");
    fireEvent.pointerDown(document.body);
    fireEvent.mouseDown(document.body);
    expect(resolveReloadConflict).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(useExternalRootStore.getState().conflicts).toEqual([conflict]);
  });

  it("1 件目を選んだ後に出る 2 件目は、押し続けの Enter で選ばれず、焦点は見出しに戻る", async () => {
    resolveReloadConflict.mockClear();
    const user = userEvent.setup();
    const second = { ...conflict, sceneId: "scene-2", relPath: "b.md" };
    useExternalRootStore.setState({ conflicts: [conflict] });
    render(<ReloadConflictDialog />);

    await user.tab();
    await user.tab();
    await user.keyboard("{Enter}");
    expect(resolveReloadConflict).toHaveBeenCalledTimes(1);

    await act(async () => {
      useExternalRootStore.setState({ conflicts: [second] });
    });
    const title = screen.getByText("externalMount.conflictTitle");
    await waitFor(() => expect(document.activeElement).toBe(title));

    const reload = screen.getByRole("button", { name: "externalMount.reload" });
    expect(fireEvent.keyDown(reload, { key: "Enter", repeat: true })).toBe(
      false,
    );
    await user.keyboard("{Enter}");
    expect(resolveReloadConflict).toHaveBeenCalledTimes(1);
    expect(useExternalRootStore.getState().conflicts).toEqual([second]);
  });

  it("上に終了失敗の画面が出ても操作でき、閉じた後に競合へ答えられる", async () => {
    const user = userEvent.setup();
    useExternalRootStore.setState({ conflicts: [conflict] });
    const onCancel = vi.fn();
    const noop = () => {};
    const view = (open: boolean) => (
      <>
        <ReloadConflictDialog />
        <CloseSaveFailureDialog
          open={open}
          onCancel={onCancel}
          onRetry={noop}
          onExport={noop}
          onDiscard={noop}
        />
      </>
    );
    const { rerender } = render(view(false));
    rerender(view(true));

    await user.click(screen.getByRole("button", { name: "common.cancel" }));
    expect(onCancel).toHaveBeenCalled();

    rerender(view(false));
    await user.click(
      screen.getByRole("button", { name: "externalMount.reload" }),
    );
    expect(resolveReloadConflict).toHaveBeenLastCalledWith("reload");
  });
});

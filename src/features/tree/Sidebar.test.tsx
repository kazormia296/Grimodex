// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

// 試験ごとに module を読み直すので、負荷の高い時の既定の 5 秒では足りない。
vi.setConfig({ testTimeout: 30_000 });

afterEach(() => {
  cleanup();
  vi.doUnmock("./ScenesPanel");
  vi.doUnmock("./scenesPanelLoader");
  vi.resetModules();
});

describe("Sidebar", () => {
  it("最初のクリックで開き、読込中の本文入力も表示後の絞り込みも残す", async () => {
    const { Sidebar } = await import("./Sidebar");
    const scenes = await import("./ScenesPanel");
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const load = vi.fn(async () => {
      await pending;
      return scenes;
    });
    vi.doMock("./ScenesPanel", load);
    function Workspace() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>場面一覧</button>
          <textarea aria-label="本文" />
          {open && <Sidebar />}
        </>
      );
    }
    const { container } = render(<Workspace />);
    expect(load).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "場面一覧" }));
    expect(
      container.querySelector("[data-panel-loading-skeleton]"),
    ).toBeTruthy();
    const body = screen.getByRole("textbox", { name: "本文" });
    body.focus();
    fireEvent.change(body, { target: { value: "あ" } });
    release();
    const filter = await screen.findByTestId("scenes-filter-input");
    expect(load).toHaveBeenCalledTimes(1);
    expect(body).toHaveValue("あ");
    expect(body).toHaveFocus();
    fireEvent.change(filter, { target: { value: "い" } });
    expect(filter).toHaveValue("い");
  });

  it.each(["再試行", "開き直し"])("失敗後の%s", async (action) => {
    const { Sidebar } = await import("./Sidebar");
    vi.doMock("./ScenesPanel", () => {
      throw new Error("load failed");
    });
    const { rerender } = render(<Sidebar isActive />);
    const retry = await screen.findByRole("button", { name: "再試行" });
    vi.doUnmock("./ScenesPanel");
    await import("./ScenesPanel");
    if (action === "再試行") {
      fireEvent.click(retry);
    } else {
      rerender(<Sidebar isActive={false} />);
      rerender(<Sidebar isActive />);
    }
    const filter = await screen.findByTestId("scenes-filter-input");
    fireEvent.change(filter, { target: { value: "絞り込み" } });
    rerender(<Sidebar isActive={false} />);
    rerender(<Sidebar isActive />);
    expect(screen.getByTestId("scenes-filter-input")).toBe(filter);
    expect(filter).toHaveValue("絞り込み");
  });

  it("隠れている間は読まず、表示した時に読む", async () => {
    const scenes = await import("./ScenesPanel");
    const load = vi.fn(async () => scenes);
    vi.doMock("./scenesPanelLoader", () => ({
      loadedScenesPanel: () => null,
      loadScenesPanel: load,
    }));
    const { Sidebar } = await import("./Sidebar");
    const { rerender } = render(<Sidebar isActive={false} />);
    expect(load).not.toHaveBeenCalled();
    rerender(<Sidebar isActive />);
    expect(load).toHaveBeenCalledTimes(1);
    await screen.findByTestId("scenes-filter-input");
  });

  it("先読みの後は、最初の描画から一覧を出す", async () => {
    const { Sidebar } = await import("./Sidebar");
    const { PANEL_COMPONENT_MAP } =
      await import("@/features/layout/panelComponents");
    const { isPanelLoaded, preloadPanel } =
      await import("@/features/layout/panelPreload");
    expect(PANEL_COMPONENT_MAP.scenes).toBe(Sidebar);
    expect(isPanelLoaded("scenes")).toBe(false);
    await preloadPanel("scenes");
    expect(isPanelLoaded("scenes")).toBe(true);
    const { container } = render(<Sidebar />);
    expect(screen.getByTestId("scenes-filter-input")).toBeInTheDocument();
    expect(container.querySelector("[data-panel-loading-skeleton]")).toBeNull();
  });

  it("読込中に閉じて開き直しても、読込みは 1 回で一覧が出る", async () => {
    const { Sidebar } = await import("./Sidebar");
    const scenes = await import("./ScenesPanel");
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const load = vi.fn(async () => {
      await pending;
      return scenes;
    });
    vi.doMock("./ScenesPanel", load);
    const first = render(<Sidebar />);
    first.unmount();
    render(
      <StrictMode>
        <Sidebar />
      </StrictMode>,
    );
    release();
    await screen.findByTestId("scenes-filter-input");
    expect(load).toHaveBeenCalledTimes(1);
  });
});

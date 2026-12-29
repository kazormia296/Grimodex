// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import {
  ChronicleToolbar,
  type ChronicleToolbarProps,
} from "./ChronicleToolbar";

function makeProps(
  over: Partial<ChronicleToolbarProps> = {},
): ChronicleToolbarProps {
  return {
    issueCount: 0,
    showLegend: false,
    showEventList: false,
    showInspector: false,
    showEdges: true,
    density: "standard" as const,
    labelsOn: true,
    locked: false,
    calendar: null,
    creating: false,
    onNew: vi.fn(),
    onExtract: vi.fn(),
    onShowRemovedApprovals: vi.fn(),
    removedApprovalCount: null,
    onSaveCalendar: vi.fn(),
    onToggleLock: vi.fn(),
    onGotoConflict: vi.fn(),
    onToggleEdges: vi.fn(),
    onZoomIn: vi.fn(),
    onZoomOut: vi.fn(),
    onFit: vi.fn(),
    onToggleLegend: vi.fn(),
    onToggleEventList: vi.fn(),
    onToggleInspector: vi.fn(),
    onSetDensity: vi.fn(),
    onToggleLabels: vi.fn(),
    ...over,
  };
}

describe("ChronicleToolbar", () => {
  it("keeps the Calendar editor mounted when its trigger is clicked during a pending save", async () => {
    let resolveSave: (() => void) | undefined;
    const onSaveCalendar = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const { getByTestId, getByText, queryByRole } = render(
      <ChronicleToolbar {...makeProps({ onSaveCalendar })} />,
    );

    fireEvent.click(getByTestId("toolbar-calendar"));
    fireEvent.click(getByText("保存"));
    expect(onSaveCalendar).toHaveBeenCalledOnce();

    fireEvent.click(getByTestId("toolbar-calendar"));
    expect(queryByRole("dialog")).toBeTruthy();

    resolveSave?.();
    await waitFor(() => expect(queryByRole("dialog")).toBeNull());
  });

  it("承認が外れた提案は、件数が分かって 1 件以上の時だけ数を出す", () => {
    for (const unknownOrNone of [null, 0]) {
      const view = render(
        <ChronicleToolbar
          {...makeProps({ removedApprovalCount: unknownOrNone })}
        />,
      );
      expect(view.queryByTestId("toolbar-removed-approvals-count")).toBeNull();
      view.unmount();
    }
    const onShowRemovedApprovals = vi.fn();
    const view = render(
      <ChronicleToolbar
        {...makeProps({ removedApprovalCount: 3, onShowRemovedApprovals })}
      />,
    );
    expect(
      view.getByTestId("toolbar-removed-approvals-count").textContent,
    ).toBe("3");
    fireEvent.click(view.getByTestId("toolbar-removed-approvals"));
    expect(onShowRemovedApprovals).toHaveBeenCalledTimes(1);
  });

  it("密度ボタンにアイコンが付く（従来テキストのみ→アイコン追加）", () => {
    const { getByTestId } = render(<ChronicleToolbar {...makeProps()} />);
    expect(getByTestId("toolbar-density").querySelector("svg")).toBeTruthy();
  });

  it("凡例ボタンにアイコンが付く（従来テキストのみ→アイコン追加）", () => {
    const { getByTestId } = render(<ChronicleToolbar {...makeProps()} />);
    expect(getByTestId("toolbar-legend").querySelector("svg")).toBeTruthy();
  });

  it("日付表示の凡例は因果と因果の矛盾を破線で示し、前後表示では日付の操作説明を隠す", () => {
    const props = makeProps({
      showLegend: true,
      temporalViewMode: "beforeAfter",
    });
    const view = render(<ChronicleToolbar {...props} />);
    expect(view.getByText(/ドラッグで移動/)).toBeTruthy();
    const lines = view.container.querySelectorAll("[stroke-dasharray]");
    expect(lines).toHaveLength(2);
    for (const line of lines)
      expect(line.getAttribute("stroke-dasharray")).toBe("5 4");
    view.rerender(<ChronicleToolbar {...props} temporalViewEnabled />);
    expect(view.queryByText(/ドラッグで移動/)).toBeNull();
  });

  it("前後切り替えは有効時だけ表示し、表示モードを切り替える", () => {
    const onSetTemporalViewMode = vi.fn();
    const hidden = render(<ChronicleToolbar {...makeProps()} />);
    expect(hidden.queryByTestId("chronicle-temporal-mode")).toBeNull();
    hidden.unmount();

    const view = render(
      <ChronicleToolbar
        {...makeProps({
          temporalViewEnabled: true,
          temporalViewMode: "date",
          onSetTemporalViewMode,
        })}
      />,
    );
    fireEvent.click(view.getByTestId("chronicle-mode-before-after"));
    expect(onSetTemporalViewMode).toHaveBeenCalledWith("beforeAfter");
    view.rerender(
      <ChronicleToolbar
        {...makeProps({
          temporalViewEnabled: true,
          temporalViewMode: "beforeAfter",
          onSetTemporalViewMode,
        })}
      />,
    );
    expect(view.queryByTestId("toolbar-zoom-in")).toBeNull();
    expect(view.queryByTestId("toolbar-density")).toBeNull();
    expect(view.queryByTitle(/編集ロック/)).toBeNull();
    expect(view.queryByTitle("ラベル表示")).toBeNull();
  });

  it("アイコンのみ縮退でも分かるよう主要ボタンに title を付ける", () => {
    const { getByTestId } = render(<ChronicleToolbar {...makeProps()} />);
    expect(getByTestId("toolbar-new").getAttribute("title")).toBeTruthy();
    expect(getByTestId("toolbar-density").getAttribute("title")).toBeTruthy();
    expect(getByTestId("toolbar-legend").getAttribute("title")).toBeTruthy();
  });

  it("ラベルは narrow で畳めるよう collapse クラス付き span に包む", () => {
    const { getByTestId } = render(<ChronicleToolbar {...makeProps()} />);
    // 密度ボタン内の最初の span がラベル。@container の max 幅変種で畳む。
    const span = getByTestId("toolbar-density").querySelector("span");
    expect(span?.className).toContain("@max-");
  });

  it("ツールバー行が @container（コンテナクエリの基準）", () => {
    const { getByTestId } = render(<ChronicleToolbar {...makeProps()} />);
    // 行 = new ボタンの祖先。@container クラスを持つ。
    const row = getByTestId("toolbar-new").parentElement as HTMLElement;
    expect(row.className).toContain("@container");
  });

  it("Glass ホストを覆う不透明なカード塗りを持たない", () => {
    const { getByTestId } = render(<ChronicleToolbar {...makeProps()} />);
    expect(getByTestId("chronicle-toolbar").className).not.toContain("bg-card");
  });
});

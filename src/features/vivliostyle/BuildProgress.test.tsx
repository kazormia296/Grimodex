// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BuildProgress } from "./BuildProgress";

describe("BuildProgress", () => {
  it("待機中は前回のログを表示しない", () => {
    const { container } = render(
      <BuildProgress
        status={{ phase: "idle" }}
        logs={["前回のログ"]}
        onAbort={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("組版中は直近6行を順に表示し、完了すると中止操作を閉じる", () => {
    const logs = ["開始", "設定", "読込", "章1", "章2", "章3", "出力"];
    const onAbort = vi.fn();
    const { rerender } = render(
      <BuildProgress
        status={{ phase: "running", runId: "run-1" }}
        logs={logs}
        onAbort={onAbort}
      />,
    );
    expect(
      screen.getByText("設定\n読込\n章1\n章2\n章3\n出力", {
        normalizer: (text) => text,
      }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "中止" }));
    expect(onAbort).toHaveBeenCalledOnce();

    rerender(
      <BuildProgress
        status={{ phase: "done", outputToken: "output-1" }}
        logs={logs}
        onAbort={onAbort}
      />,
    );
    expect(screen.getByText("組版が完了しました")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "中止" }),
    ).not.toBeInTheDocument();
  });
});

// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CliStatusBanner } from "./CliStatusBanner";

describe("CliStatusBanner", () => {
  it("検出を拒否された場合も手動パスで再検出でき、成功後はバージョンとパスを表示する", () => {
    const path = "/opt/vivliostyle/bin/vivliostyle";
    const props = {
      binaryPath: "",
      onBinaryPathChange: vi.fn(),
      onRedetect: vi.fn(),
    };
    const refusal = "この設定では検出できません";
    const { rerender } = render(
      <CliStatusBanner {...props} detected={null} refusal={refusal} />,
    );
    expect(screen.getByText(refusal)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "コピー" }),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: path } });
    expect(props.onBinaryPathChange).toHaveBeenCalledWith(path);
    rerender(
      <CliStatusBanner
        {...props}
        binaryPath={path}
        detected={null}
        refusal={refusal}
      />,
    );
    expect(screen.getByRole("textbox")).toHaveValue(path);
    fireEvent.click(screen.getByText("再検出", { selector: "button" }));
    expect(props.onRedetect).toHaveBeenCalledOnce();

    rerender(
      <CliStatusBanner {...props} binaryPath={path} detected={undefined} />,
    );
    expect(screen.getByText("Vivliostyle CLI を確認中…")).toBeInTheDocument();
    rerender(
      <CliStatusBanner
        {...props}
        binaryPath={path}
        detected={{ path, version: "9.0.0" }}
      />,
    );
    expect(
      screen.getByText("Vivliostyle CLI 検出済み（9.0.0）"),
    ).toBeInTheDocument();
    expect(screen.getByText(path)).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("コピーが一度拒否されてもコマンドを読め、再試行でクリップボードにコピーできる", async () => {
    const user = userEvent.setup();
    const command = "npm install -g @vivliostyle/cli";
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(
      new Error("denied"),
    );
    render(
      <CliStatusBanner
        detected={null}
        binaryPath=""
        onBinaryPathChange={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "コピー" }));
    expect(screen.getByText(command)).toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toBe("");
    await user.click(screen.getByRole("button", { name: "コピー" }));
    expect(await navigator.clipboard.readText()).toBe(command);
    expect(
      screen.getByRole("button", { name: "コピー済み" }),
    ).toBeInTheDocument();
  });
});

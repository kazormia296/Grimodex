// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { BuildFooter } from "./BuildFooter";

it("選択が空になると新規の書き出しとプレビュー開始を止め、実行中のプレビューは停止できる", () => {
  const props = {
    sceneCount: 2,
    totalScenes: 4,
    charCount: 2300,
    isRunning: false,
    canBuild: true,
    onBuild: vi.fn(),
    previewRunning: false,
    canPreview: true,
    onPreview: vi.fn(),
  };
  const { rerender } = render(<BuildFooter {...props} />);
  expect(screen.getByText("選択中: 2/4 シーン")).toBeInTheDocument();
  expect(
    screen.getByText(`約${(2300).toLocaleString()}文字`),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "書き出し" }));
  expect(props.onBuild).toHaveBeenCalledOnce();
  expect(props.onPreview).not.toHaveBeenCalled();

  const empty = {
    ...props,
    sceneCount: 0,
    charCount: 0,
    canBuild: false,
    canPreview: false,
  };
  rerender(<BuildFooter {...empty} />);
  expect(screen.getByText("選択中: 0/4 シーン")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "書き出し" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "プレビュー" })).toBeDisabled();

  rerender(<BuildFooter {...empty} previewRunning />);
  expect(screen.getByText("プレビュー実行中")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "プレビュー停止" }));
  expect(props.onPreview).toHaveBeenCalledOnce();
});

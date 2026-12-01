// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ThemePicker } from "./ThemePicker";

it("縦書きと横書きのテーマを選べ、固定中は別の判型へ変更できない", async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  const { rerender } = render(
    <ThemePicker value="bunko-vertical" onChange={onChange} />,
  );
  expect(screen.getByRole("radio", { checked: true })).toHaveAccessibleName(
    "文庫判（縦書き）",
  );
  await user.click(screen.getByRole("radio", { name: "新書判（縦書き）" }));
  expect(onChange).toHaveBeenLastCalledWith("shinsho-vertical");
  await user.click(screen.getByRole("radio", { name: "A4（横書き）" }));
  expect(onChange).toHaveBeenLastCalledWith("a4-horizontal");

  rerender(<ThemePicker value="a4-horizontal" onChange={onChange} disabled />);
  expect(screen.getByRole("radio", { checked: true })).toHaveAccessibleName(
    "A4（横書き）",
  );
  await user.click(screen.getByRole("radio", { name: "文庫判（縦書き）" }));
  expect(onChange).toHaveBeenCalledTimes(2);
});

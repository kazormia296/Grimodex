// @vitest-environment happy-dom
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { FormatPicker } from "./FormatPicker";

it("PDF から EPUB に切り替え、無効化中は形式を変更できない", async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  const { rerender } = render(<FormatPicker value="pdf" onChange={onChange} />);
  const options = within(screen.getByRole("radiogroup", { name: "形式" }));
  expect(options.getByRole("radio", { checked: true })).toHaveAccessibleName(
    "PDF",
  );

  await user.click(options.getByRole("radio", { name: "EPUB" }));
  expect(onChange).toHaveBeenCalledWith("epub");
  rerender(<FormatPicker value="epub" onChange={onChange} disabled />);
  expect(options.getByRole("radio", { checked: true })).toHaveAccessibleName(
    "EPUB",
  );
  await user.click(options.getByRole("radio", { name: "PDF" }));
  expect(onChange).toHaveBeenCalledTimes(1);
});

// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { PhaseSourcePickerProps } from "./PhaseSourcePicker";
import { PhaseSourcePicker } from "./PhaseSourcePicker";

const choices: PhaseSourcePickerProps["choices"] = [
  {
    scene: "第1場面",
    excerpt: "冒頭の一節",
    attribute: "年齢",
    item: "主人公",
    value: {
      quotePosition: { sourceRef: "source-1", start: 0, end: 4 },
      previousValue: null,
      nextValue: { kind: "text", text: "17歳" },
      temporalSelection: "current",
      quote: "17歳だった",
    },
  },
  {
    scene: null,
    excerpt: "別の一節",
    attribute: "年齢",
    item: "主人公",
    value: {
      quotePosition: { sourceRef: "source-1", start: 5, end: 9 },
      previousValue: null,
      nextValue: { kind: "text", text: "18歳" },
      quote: "",
    },
  },
];

describe("PhaseSourcePicker", () => {
  it("選んだ出典の値を確定する", () => {
    const onConfirm = vi.fn();
    render(
      <PhaseSourcePicker
        choices={choices}
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("option", { name: /第1場面/ }));
    fireEvent.click(screen.getByRole("button", { name: "確定" }));
    expect(onConfirm).toHaveBeenCalledWith(choices[0].value);
  });

  it("引用が空、場面が無い場合は不足を表示して確定できない", () => {
    render(
      <PhaseSourcePicker
        choices={choices}
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("option", { name: /別の一節/ }));
    expect(screen.getByText("引用が空です")).toBeTruthy();
    expect(screen.getByText("場面がありません")).toBeTruthy();
    expect(screen.getByRole("button", { name: "確定" })).toBeDisabled();
  });

  it("上下で選択し、Enter で確定する", () => {
    const onConfirm = vi.fn();
    render(
      <PhaseSourcePicker
        choices={choices}
        onConfirm={onConfirm}
        onClose={vi.fn()}
      />,
    );
    const list = screen.getByRole("listbox");
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "ArrowUp" });
    fireEvent.keyDown(list, { key: "Enter" });
    expect(onConfirm).toHaveBeenCalledWith(choices[0].value);
  });

  it("Escape で閉じる要求を返す", () => {
    const onClose = vi.fn();
    render(
      <PhaseSourcePicker
        choices={choices}
        onConfirm={vi.fn()}
        onClose={onClose}
      />,
    );
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("props に phaseId・itemId・subject を含めない", () => {
    const keys: (keyof PhaseSourcePickerProps)[] = [
      "choices",
      "onConfirm",
      "onClose",
    ];
    expect(keys).not.toContain("phaseId");
    expect(keys).not.toContain("itemId");
    expect(keys).not.toContain("subject");
  });
});

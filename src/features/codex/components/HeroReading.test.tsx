// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { HeroReading } from "./HeroReading";

describe("HeroReading", () => {
  it("shows the first name reading in an editable field and counts alternates", () => {
    render(
      <HeroReading
        name="刹那"
        readings={{ 刹那: ["せつな", "せちな"], セツナ: ["せつな"] }}
        enabled
        onCommit={vi.fn()}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.getByTestId("codex-hero-reading-input")).toHaveValue(
      "せつな",
    );
    expect(screen.getByTestId("codex-hero-reading-more")).toHaveTextContent(
      "+1",
    );
    expect(screen.queryByText("せちな")).not.toBeInTheDocument();
    expect(screen.queryByText("セツナ")).not.toBeInTheDocument();
  });

  it("uses a muted derived reading when an explicit reading is absent", () => {
    render(
      <HeroReading
        name="セツナ"
        readings={{}}
        enabled
        onCommit={vi.fn()}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.getByTestId("codex-hero-reading-input")).toHaveValue(
      "せつな",
    );
    expect(screen.getByTestId("codex-hero-reading")).toHaveAttribute(
      "data-derived",
      "true",
    );
  });

  it("renders an empty reading input for a kanji name with no reading", () => {
    render(
      <HeroReading
        name="刹那"
        readings={{}}
        enabled
        onCommit={vi.fn()}
        onOpen={vi.fn()}
      />,
    );

    expect(screen.getByTestId("codex-hero-reading-input")).toHaveValue("");
    expect(screen.getByTestId("codex-hero-reading-input")).toHaveAttribute(
      "placeholder",
      "読みを入力…",
    );
  });

  it("trims and commits an edited representative reading on blur", () => {
    const onCommit = vi.fn();
    render(
      <HeroReading
        name="刹那"
        readings={{ 刹那: ["せつな"] }}
        enabled
        onCommit={onCommit}
        onOpen={vi.fn()}
      />,
    );

    const input = screen.getByTestId("codex-hero-reading-input");
    fireEvent.change(input, { target: { value: " せちな " } });
    fireEvent.blur(input);

    expect(onCommit).toHaveBeenCalledWith("せちな");
  });

  it("does not persist an unchanged automatically derived reading", () => {
    const onCommit = vi.fn();
    render(
      <HeroReading
        name="セツナ"
        readings={{}}
        enabled
        onCommit={onCommit}
        onOpen={vi.fn()}
      />,
    );

    fireEvent.blur(screen.getByTestId("codex-hero-reading-input"));
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("restores the current reading without saving when Escape is pressed", () => {
    const onCommit = vi.fn();
    render(
      <HeroReading
        name="刹那"
        readings={{ 刹那: ["せつな"] }}
        enabled
        onCommit={onCommit}
        onOpen={vi.fn()}
      />,
    );

    const input = screen.getByTestId("codex-hero-reading-input");
    fireEvent.change(input, { target: { value: "せちな" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(input).toHaveValue("せつな");
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("opens complete reading management from the adjacent action", () => {
    const onOpen = vi.fn();
    render(
      <HeroReading
        name="刹那"
        readings={{ 刹那: ["せつな"] }}
        enabled
        onCommit={vi.fn()}
        onOpen={onOpen}
      />,
    );
    fireEvent.click(screen.getByTestId("codex-hero-reading-manage"));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("is absent outside Japanese projects", () => {
    render(
      <HeroReading
        name="Setsuna"
        readings={{ Setsuna: ["せつな"] }}
        enabled={false}
        onCommit={vi.fn()}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("codex-hero-reading")).not.toBeInTheDocument();
  });

  it("打っている途中に改名が届いても、打ちかけは残り、離れると保存する", () => {
    const onCommit = vi.fn();
    const view = (name: string) => (
      <HeroReading
        name={name}
        readings={{}}
        enabled
        onCommit={onCommit}
        onOpen={vi.fn()}
      />
    );
    const { rerender } = render(view("旧名"));
    const input = screen.getByTestId("codex-hero-reading-input");
    fireEvent.change(input, { target: { value: "しんめい" } });
    rerender(view("新名"));
    expect(input).toHaveValue("しんめい");
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledWith("しんめい");
  });

  it("元の読みに戻した欄は編集中にせず、改名が届いても旧名の読みを保存しない", () => {
    const onCommit = vi.fn();
    const view = (name: string) => (
      <HeroReading
        name={name}
        readings={{ 旧名: ["きゅうめい"] }}
        enabled
        onCommit={onCommit}
        onOpen={vi.fn()}
      />
    );
    const { rerender } = render(view("旧名"));
    const input = screen.getByTestId("codex-hero-reading-input");
    fireEvent.change(input, { target: { value: "きゅうめ" } });
    fireEvent.change(input, { target: { value: "きゅうめい" } });
    rerender(view("新名"));
    fireEvent.blur(input);
    expect(input).toHaveValue("");
    expect(onCommit).not.toHaveBeenCalled();
  });
});

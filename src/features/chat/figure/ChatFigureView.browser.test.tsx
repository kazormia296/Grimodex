import { render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { star } from "./chatFigure.fixture";
import { ChatFigureView } from "./ChatFigureView";

it("40 項目の箱が図の内側に収まり、長い名前は箱の中で省略される", async () => {
  const name = "長い名前".repeat(20);
  const { container } = render(
    <ChatFigureView
      figure={star(40)}
      entries={new Map([["entry-0", { name, color: "#123456" }]])}
      registered={[]}
      onOpenEntry={vi.fn()}
    />,
  );
  await waitFor(() =>
    expect(container.querySelectorAll("rect")).toHaveLength(40),
  );
  const svg = container.querySelector("svg")!.getBoundingClientRect();
  const boxes = Array.from(container.querySelectorAll("rect"), (rect) =>
    rect.getBoundingClientRect(),
  );
  for (const [index, box] of boxes.entries()) {
    expect(box.width).toBeGreaterThan(0);
    expect(box.left).toBeGreaterThan(svg.left);
    expect(box.right).toBeLessThan(svg.right);
    expect(box.top).toBeGreaterThan(svg.top);
    expect(box.bottom).toBeLessThan(svg.bottom);
    for (const other of boxes.slice(index + 1)) {
      expect(
        box.right < other.left ||
          other.right < box.left ||
          box.bottom < other.top ||
          other.bottom < box.top,
      ).toBe(true);
    }
  }
  const label = container.querySelector<HTMLElement>(`[title="${name}"]`)!;
  expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
  expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
  expect(label.getBoundingClientRect().width).toBeLessThan(boxes[0].width);
});

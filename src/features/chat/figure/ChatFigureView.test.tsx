// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as layout from "./chatFigureLayout";
import { star } from "./chatFigure.fixture";
import { ChatFigureView } from "./ChatFigureView";
import type { ChatFigure } from "../../../../electron/shared/chatFigure";

const entries = new Map([
  ["entry-0", { name: "Current name", color: "#123456" }],
]);
const props = { entries, registered: [false], onOpenEntry: vi.fn() };
const toggle = () => screen.getByRole("button", { name: "文字で見る" });

afterEach(() => {
  vi.restoreAllMocks();
});

function diagram() {
  return screen.getByRole("group");
}

function centers(svg: Element) {
  return Array.from(svg.querySelectorAll("rect"), (box) => {
    const transform = box.closest("[transform]")!.getAttribute("transform")!;
    const [x, y] = transform.slice(10, -1).split(" ").map(Number);
    return { x, y };
  });
}

describe("ChatFigureView", () => {
  it("現在名・削除済み・未登録を区別し、線の言葉は文字として表示する", () => {
    const figure = star(3, "names");
    render(
      <ChatFigureView
        {...props}
        registered={[true]}
        figure={{
          ...figure,
          nodes: [
            ...figure.nodes.slice(0, 2),
            { ...figure.nodes[2], codexId: null },
          ],
          edges: [{ ...figure.edges[0], label: "<b>knows</b>" }],
        }}
      />,
    );
    const svg = diagram();
    expect(screen.getByText("Current name")).toBeTruthy();
    expect(screen.getByText(/項目1.*作品から消えています/)).toBeTruthy();
    expect(screen.getByText(/項目2.*作品に無い項目/)).toBeTruthy();
    expect(svg.querySelector("b")).toBeNull();
    expect(
      svg.querySelector("path[stroke]")!.getAttribute("stroke-dasharray"),
    ).toBeNull();
    fireEvent.click(toggle());
    expect(screen.getByText(/Current name → 項目1.*登録済み/)).toBeTruthy();
    expect(screen.getAllByText(/<b>knows<\/b>/)).toHaveLength(2);
  });

  it("長い関係名は図でだけ省略し、title と一覧に全文を残す", () => {
    const pair = star(2);
    const label = "🌱".repeat(40);
    const figure = { ...pair, edges: [{ ...pair.edges[0], label }] };
    render(<ChatFigureView {...props} figure={figure} />);
    const svg = diagram();
    expect(svg.querySelector("text")?.textContent).toBe("🌱".repeat(9) + "…");
    expect(svg.querySelector("title")?.textContent).toBe(label);
    fireEvent.click(toggle());
    expect(
      screen.getByText((text) => text.includes(`: ${label}:`)),
    ).toBeTruthy();
  });

  it("見出しは一度だけ読み、項目をクリック・Enter・Space で開く", () => {
    const onOpenEntry = vi.fn();
    render(
      <ChatFigureView
        {...props}
        figure={star(2, "keys")}
        onOpenEntry={onOpenEntry}
      />,
    );
    const svg = diagram();
    expect(svg.getAttribute("role")).not.toBe("img");
    expect(document.querySelectorAll('[aria-label="Relations"]')).toHaveLength(
      0,
    );
    const button = screen.getByRole("button", { name: "Current name" });
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: "Enter" });
    expect(fireEvent.keyDown(button, { key: " " })).toBe(false);
    expect(onOpenEntry.mock.calls).toEqual([
      ["entry-0"],
      ["entry-0"],
      ["entry-0"],
    ]);
  });

  it("往復と並行のラベルと向きを分け、自己参照は一覧にだけ出す", () => {
    const figure = star(2, "edges");
    const edge = figure.edges[0];
    const edges: ChatFigure["edges"] = [
      { ...edge, label: "first" },
      { ...edge, from: edge.to, to: edge.from, label: "back" },
      { ...edge, direction: "none", label: "third" },
      { ...edge, to: edge.from, label: "loop" },
    ];
    render(<ChatFigureView {...props} figure={{ ...figure, edges }} />);
    const lines = diagram().querySelectorAll("path[stroke]");
    expect(lines).toHaveLength(3);
    expect(lines[0].getAttribute("stroke-dasharray")).toBe("6 4");
    expect(lines[0].getAttribute("marker-end")).toBeTruthy();
    expect(lines[2].getAttribute("marker-end")).toBeNull();
    for (const line of lines) expect(line.getAttribute("d")).toContain("C");
    const arrows = diagram().querySelectorAll("polygon");
    expect(arrows).toHaveLength(2);
    expect(arrows[0].getAttribute("transform")).toContain("scale(1 1)");
    expect(arrows[1].getAttribute("transform")).toContain("scale(-1 1)");
    const labels = ["first", "back", "third"].map((label) =>
      screen.getByText(label),
    );
    expect(new Set(labels.map((label) => label.getAttribute("y"))).size).toBe(
      3,
    );
    expect(labels[0].getAttribute("fill")).toContain("--foreground");
    expect(screen.queryByText("loop")).toBeNull();
    fireEvent.click(toggle());
    expect(screen.getByText(/Current name — 項目1.*third/)).toBeTruthy();
    expect(screen.getByText(/Current name → Current name.*loop/)).toBeTruthy();
  });

  it.each([15, 25, 40])("星形 %i 項目の箱が重ならず図に収まる", (count) => {
    render(<ChatFigureView {...props} figure={star(count)} />);
    const svg = diagram();
    const [, , width, height] = svg
      .getAttribute("viewBox")!
      .split(" ")
      .map(Number);
    const points = centers(svg);
    expect(points).toHaveLength(count);
    for (const [i, { x, y }] of points.entries()) {
      expect(Math.min(x, width - x)).toBeGreaterThan(75);
      expect(Math.min(y, height - y)).toBeGreaterThan(22);
      for (const other of points.slice(i + 1)) {
        expect(Math.abs(x - other.x) > 150 || Math.abs(y - other.y) > 44).toBe(
          true,
        );
      }
    }
  });

  it("両端や長さが仕様に合わない線を配置に渡さない", () => {
    const run = vi.spyOn(layout, "layoutFigure");
    const figure = star(2, "invalid");
    const edge = figure.edges[0];
    for (const invalid of [
      { ...edge, to: "missing" },
      { ...edge, label: "字".repeat(41) },
    ]) {
      const view = render(
        <ChatFigureView {...props} figure={{ ...figure, edges: [invalid] }} />,
      );
      expect(view.container.childElementCount).toBe(0);
      view.unmount();
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("線がない 1 項目は中央に置く", () => {
    render(<ChatFigureView {...props} figure={star(1)} />);
    const svg = diagram();
    const [, , width, height] = svg
      .getAttribute("viewBox")!
      .split(" ")
      .map(Number);
    expect(centers(svg)).toEqual([{ x: width / 2, y: height / 2 }]);
    expect(svg.querySelector("path[stroke]")).toBeNull();
  });

  it("同じ構造なら表示内容が変わっても同じ配置を使う", () => {
    const figure = star(4);
    const first = render(<ChatFigureView {...props} figure={figure} />);
    const points = centers(diagram());
    first.unmount();
    const changed = {
      ...figure,
      nodes: figure.nodes.map((node) => ({
        ...node,
        name: "new",
        codexId: null,
      })),
      edges: figure.edges.map((edge) => ({ ...edge, label: "new" })).reverse(),
    };
    render(<ChatFigureView {...props} figure={changed} />);
    expect(centers(diagram())).toEqual(points);
  });

  it("1〜40 項目・0〜60 本で配置が再現し、箱と関係名の領域が重ならない", () => {
    for (let count = 0; count <= 60; count++) {
      const size = count === 0 ? 1 : 2 + ((count - 1) % 39);
      const base = star(size);
      const edges = Array.from({ length: count }, (_, i) => {
        const from = (i * 7) % size;
        const to = (from + 1 + (i % (size - 1))) % size;
        return {
          ...base.edges[0],
          from: base.nodes[from].key,
          to: base.nodes[to].key,
          label: "字".repeat(40),
        };
      });
      const figure = { ...base, edges };
      const result = layout.layoutFigure(figure);
      expect(layout.layoutFigure(structuredClone(figure))).toEqual(result);
      expect(result.routes).toHaveLength(count);
      const items = [
        ...result.points.map(({ x, y }) => ({ x, y, w: 75, h: 22 })),
        ...result.routes.map(({ x, y }) => ({ x, y, w: 80, h: 12 })),
      ];
      for (const [i, { x, y, w, h }] of items.entries()) {
        expect(Math.min(x, result.width - x)).toBeGreaterThan(w);
        expect(Math.min(y, result.height - y)).toBeGreaterThan(h);
        expect(
          items
            .slice(i + 1)
            .every(
              (b) => Math.abs(x - b.x) > w + b.w || Math.abs(y - b.y) > h + b.h,
            ),
        ).toBe(true);
      }
    }
  });

  it("失敗時は一覧を開き、閉じて再び開ける", () => {
    const run = vi.spyOn(layout, "layoutFigure").mockImplementationOnce(() => {
      throw new Error("layout");
    });
    const view = <ChatFigureView {...props} figure={star(2, "error")} />;
    const first = render(view);
    expect(screen.getByText("Current name")).toBeTruthy();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle());
    expect(screen.queryByText("Current name")).toBeNull();
    fireEvent.click(toggle());
    expect(screen.getByText("Current name")).toBeTruthy();
    first.unmount();
    render(view);
    expect(diagram()).toBeTruthy();
    expect(run).toHaveBeenCalledTimes(2);
  });
});

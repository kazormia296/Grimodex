// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SyncForceLayoutEngine,
  WorkerForceLayoutEngine,
  type ForceOutput,
} from "../../map/layouts/forceEngine";
import { star } from "./chatFigure.fixture";
import { ChatFigureView } from "./ChatFigureView";
import type { ChatFigure } from "../../../../electron/shared/chatFigure";

const entries = new Map([
  ["entry-0", { name: "Current name", color: "#123456" }],
]);
const props = { entries, registered: [false], onOpenEntry: vi.fn() };
const toggle = () => screen.getByRole("button", { name: "文字で見る" });
const engine = WorkerForceLayoutEngine.prototype;

beforeEach(() => {
  vi.spyOn(engine, "run").mockImplementation(new SyncForceLayoutEngine().run);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function diagram() {
  await waitFor(() => expect(document.querySelector("svg")).not.toBeNull());
  return document.querySelector("svg")!;
}

function centers(svg: SVGSVGElement) {
  return Array.from(svg.querySelectorAll("rect"), (box) => {
    const transform = box.closest("[transform]")!.getAttribute("transform")!;
    const [x, y] = transform.slice(10, -1).split(" ").map(Number);
    return { x, y };
  });
}

describe("ChatFigureView", () => {
  it("現在名・削除済み・未登録を区別し、線の言葉は文字として表示する", async () => {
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
    const svg = await diagram();
    expect(screen.getByText("Current name")).toBeTruthy();
    expect(screen.getByText(/項目1.*作品から消えています/)).toBeTruthy();
    expect(screen.getByText(/項目2.*作品に無い項目/)).toBeTruthy();
    expect(svg.querySelector("b")).toBeNull();
    expect(
      svg.querySelector("line")!.getAttribute("stroke-dasharray"),
    ).toBeNull();
    fireEvent.click(toggle());
    expect(screen.getByText(/Current name → 項目1.*登録済み/)).toBeTruthy();
    expect(screen.getAllByText(/<b>knows<\/b>/)).toHaveLength(2);
  });

  it("見出しは一度だけ読み、項目をクリック・Enter・Space で開く", async () => {
    const onOpenEntry = vi.fn();
    render(
      <ChatFigureView
        {...props}
        figure={star(2, "keys")}
        onOpenEntry={onOpenEntry}
      />,
    );
    const svg = await diagram();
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

  it("箱の縁に矢印を置き、往復と並行のラベルを分け、自己参照は一覧にだけ出す", async () => {
    const figure = star(2, "edges");
    const edge = figure.edges[0];
    const edges: ChatFigure["edges"] = [
      { ...edge, label: "first" },
      { ...edge, from: edge.to, to: edge.from, label: "back" },
      { ...edge, direction: "none", label: "third" },
      { ...edge, to: edge.from, label: "loop" },
    ];
    render(<ChatFigureView {...props} figure={{ ...figure, edges }} />);
    const svg = await diagram();
    const lines = svg.querySelectorAll("line");
    expect(lines).toHaveLength(3);
    expect(lines[0].getAttribute("stroke-dasharray")).toBe("6 4");
    expect(lines[0].getAttribute("marker-end")).toBeTruthy();
    expect(lines[2].getAttribute("marker-end")).toBeNull();
    const [, target] = centers(svg);
    const dx = Math.abs(Number(lines[0].getAttribute("x2")) - target.x);
    const dy = Math.abs(Number(lines[0].getAttribute("y2")) - target.y);
    expect(Math.max(dx / 75, dy / 22)).toBeCloseTo(1);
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

  it.each([15, 25, 40])(
    "星形 %i 項目の箱が重ならず図に収まる",
    async (count) => {
      render(<ChatFigureView {...props} figure={star(count)} />);
      const svg = await diagram();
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
          expect(
            Math.abs(x - other.x) > 150 || Math.abs(y - other.y) > 44,
          ).toBe(true);
        }
      }
    },
  );

  it("両端や長さが仕様に合わない線を配置に渡さない", () => {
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
    expect(engine.run).not.toHaveBeenCalled();
  });

  it("線がない 1 項目は中央に置く", async () => {
    render(<ChatFigureView {...props} figure={star(1)} />);
    const svg = await diagram();
    const [, , width, height] = svg
      .getAttribute("viewBox")!
      .split(" ")
      .map(Number);
    expect(centers(svg)).toEqual([{ x: width / 2, y: height / 2 }]);
    expect(svg.querySelector("line")).toBeNull();
  });

  it("同じ構造なら表示内容が変わっても同じ配置を使う", async () => {
    const figure = star(4, "cache");
    const first = render(<ChatFigureView {...props} figure={figure} />);
    const points = centers(await diagram());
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
    expect(centers(await diagram())).toEqual(points);
    expect(engine.run).toHaveBeenCalledTimes(1);
  });

  it("計算中の図を共有し、全表示を外した後も完了結果を使う", async () => {
    let finish!: (output: ForceOutput) => void;
    vi.mocked(engine.run).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const figure = star(3, "pending");
    const view = <ChatFigureView {...props} figure={figure} />;
    const first = render(view);
    const second = render(view);
    await waitFor(() => expect(engine.run).toHaveBeenCalled());
    first.unmount();
    second.unmount();
    await act(async () =>
      finish({
        positions: figure.nodes.map(({ key }) => ({ id: key, x: 0, y: 0 })),
      }),
    );
    render(view);
    expect(document.querySelector("svg")).not.toBeNull();
    expect(engine.run).toHaveBeenCalledTimes(1);
  });

  it("失敗時は一覧を開き、閉じて再び開ける", async () => {
    vi.mocked(engine.run).mockRejectedValueOnce(new Error("layout"));
    const view = <ChatFigureView {...props} figure={star(2, "error")} />;
    const first = render(view);
    await screen.findByText("Current name");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle());
    expect(screen.queryByText("Current name")).toBeNull();
    fireEvent.click(toggle());
    expect(screen.getByText("Current name")).toBeTruthy();
    first.unmount();
    render(view);
    await diagram();
    expect(engine.run).toHaveBeenCalledTimes(2);
  });
});

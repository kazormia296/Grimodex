// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatFigureView } from "./ChatFigureView";
import type { ChatFigure } from "../../../../electron/shared/chatFigure";

const figure: ChatFigure = {
  version: 1,
  kind: "relation",
  title: "Relations",
  nodes: [
    { key: "a", name: "Old name", codexId: "entry-a" },
    { key: "b", name: "Gone name", codexId: "entry-gone" },
    { key: "c", name: "Unlinked", codexId: null },
  ],
  edges: [{ from: "a", to: "b", label: "<b>knows</b>", direction: "forward" }],
  note: null,
};

let workerCount = 0;
class MockWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  constructor() {
    workerCount += 1;
  }
  postMessage(message: { nodes: Array<{ id: string }> }) {
    this.onmessage?.({
      data: {
        type: "done",
        positions: message.nodes.map((node, index) => ({
          id: node.id,
          x: index * 100,
          y: index * 50,
        })),
      },
    } as MessageEvent);
  }
  terminate() {}
}

const entries = new Map([
  ["entry-a", { name: "Current name", color: "#123456" }],
]);

beforeEach(() => {
  workerCount = 0;
  vi.stubGlobal("Worker", MockWorker);
});

describe("ChatFigureView", () => {
  it("uses live names, marks missing items, renders safe text and distinguishes edges in the text view", async () => {
    render(
      <ChatFigureView
        figure={figure}
        entries={entries}
        registered={[true]}
        onOpenEntry={vi.fn()}
      />,
    );
    await waitFor(() => expect(document.querySelector("svg")).not.toBeNull());
    expect(screen.getByText("Current name")).toBeTruthy();
    expect(screen.getByText(/Gone name.*作品から消えています/)).toBeTruthy();
    expect(screen.getByText(/Unlinked.*作品に無い項目/)).toBeTruthy();
    expect(document.querySelector("b")).toBeNull();
    expect(
      document.querySelector("line")?.getAttribute("stroke-dasharray"),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "文字で見る" }));
    expect(screen.getByText(/登録済み/)).toBeTruthy();
    expect(screen.getAllByText(/<b>knows<\/b>/)).toHaveLength(2);
  });

  it("opens linked items by pointer and keyboard and uses a bounded shared layout cache", async () => {
    const onOpenEntry = vi.fn();
    const first = render(
      <ChatFigureView
        figure={figure}
        entries={entries}
        registered={[false]}
        onOpenEntry={onOpenEntry}
      />,
    );
    await waitFor(() => expect(document.querySelector("svg")).not.toBeNull());
    const currentName = screen.getByText("Current name");
    fireEvent.click(currentName);
    expect(onOpenEntry).toHaveBeenCalledWith("entry-a");
    first.unmount();
    render(
      <ChatFigureView
        figure={{ ...figure }}
        entries={entries}
        registered={[false]}
        onOpenEntry={onOpenEntry}
      />,
    );
    await waitFor(() => expect(document.querySelector("svg")).not.toBeNull());
    expect(workerCount).toBe(0);
    expect(
      document.querySelector("line")?.getAttribute("stroke-dasharray"),
    ).toBe("6 4");
    fireEvent.keyDown(screen.getByRole("button", { name: "Current name" }), {
      key: "Enter",
    });
    expect(onOpenEntry).toHaveBeenCalledTimes(2);
  });
});

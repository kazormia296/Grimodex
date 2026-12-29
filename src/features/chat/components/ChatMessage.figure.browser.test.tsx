import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { star } from "../figure/chatFigure.fixture";
import { ChatMessage } from "./ChatMessage";

it("狭い返事の列では図だけが横にスクロールし、見出し・一覧・注記は折り返す", async () => {
  // 実寸の検査を遅延チャンクの配信速度に依存させない。
  await import("../figure/ChatFigureCard");
  const base = star(5);
  const figure = {
    ...base,
    title: "T".repeat(60),
    nodes: base.nodes.map((node) => ({ ...node, name: "N".repeat(100) })),
    edges: base.edges.map((edge) => ({ ...edge, label: "L".repeat(40) })),
    note: "A".repeat(200),
  };
  const record = {
    name: "show_figure",
    params: { kind: "relation", title: figure.title },
    resultSummary: "Relation diagram shown.",
    tokensUsed: 10,
    figure,
  };
  render(
    <div style={{ width: 280 }}>
      <ChatMessage
        msg={{
          id: "narrow",
          sessionId: "s1",
          role: "assistant",
          content: "",
          model: null,
          metadata: JSON.stringify({ tool_calls: [record] }),
          createdAt: "2026-01-01T00:00:00Z",
        }}
        isStreaming={false}
        onInsert={vi.fn()}
      />
    </div>,
  );
  const svg = await screen.findByRole("group");
  const viewport = svg.parentElement!;
  expect(viewport.clientWidth).toBeGreaterThan(0);
  expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth);
  expect(getComputedStyle(viewport).overflowX).toBe("auto");
  fireEvent.click(screen.getByRole("button", { expanded: false }));
  const reply = screen.getByTestId("chat-message-narrow");
  const bubble = reply.firstElementChild!;
  const card = screen.getByText(figure.note).parentElement!;
  expect(reply.clientWidth).toBe(280);
  for (const element of [reply, bubble, card]) {
    expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
  }
});

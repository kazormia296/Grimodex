import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ensureLocale } from "@/lib/i18n";
import type { AuthorOrderRow } from "@/lib/chronicleAuthorOrders";
import { ChronicleAuthorOrders } from "./ChronicleAuthorOrders";
import { ChronicleTemporalView } from "./ChronicleTemporalView";

const long = "とても長い出来事の題".repeat(12);
const orders: AuthorOrderRow[] = Array.from({ length: 40 }, (_, index) => ({
  orderId: `o${index}`,
  before: { kind: "event", eventId: "long" },
  after: { kind: "event", eventId: `e${index}` },
  rowVersion: 0,
  seen: { before: 1, after: 1 },
}));
const events = [
  { id: "long", title: long },
  ...orders.map((_, index) => ({ id: `e${index}`, title: long })),
];

afterEach(cleanup);

describe("前後の登録欄のレイアウト", () => {
  it.each([360, 900])(
    "幅 %ipx で、組が多くても図の高さを残し、欄の中でスクロールする",
    async (width) => {
      await ensureLocale("ja");
      render(
        <div className="flex flex-col" style={{ width, height: 500 }}>
          <ChronicleTemporalView
            events={[]}
            layout={{
              sections: [],
              storageEventIds: [],
              disagreements: [],
            }}
            lanes={[]}
            selectedEventId={null}
            onSelectEvent={vi.fn()}
          />
          <ChronicleAuthorOrders
            state={{
              orders,
              loadFailed: false,
              busy: false,
              retry: vi.fn(),
              add: vi.fn(async () => true),
              remove: vi.fn(async () => true),
            }}
            events={events}
            scenes={[]}
            sceneTitles={new Map()}
            conflictIds={new Set(["o0"])}
            disabled={false}
          />
        </div>,
      );
      const view = screen.getByTestId("chronicle-temporal-view");
      const panel = screen.getByTestId("chronicle-author-orders");
      expect(panel.getBoundingClientRect().height).toBeLessThanOrEqual(201);
      expect(view.getBoundingClientRect().height).toBeGreaterThanOrEqual(299);
      expect(panel.scrollHeight).toBeGreaterThan(panel.clientHeight);
      // 長い題は省略し、横にはみ出さない。「外す」は行の中に残る。
      expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
      const row = screen.getByTestId("author-order-o0");
      const remove = row.querySelector("button")!;
      expect(remove.getBoundingClientRect().right).toBeLessThanOrEqual(
        panel.getBoundingClientRect().right,
      );
      expect(remove.getBoundingClientRect().width).toBeGreaterThan(0);
      screen.getByTestId("author-order-add").scrollIntoView();
      expect(
        screen.getByTestId("author-order-add").getBoundingClientRect().bottom,
      ).toBeLessThanOrEqual(panel.getBoundingClientRect().bottom + 1);
    },
  );
});

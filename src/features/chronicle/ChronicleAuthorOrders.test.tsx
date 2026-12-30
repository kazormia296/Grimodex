// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthorOrderRow } from "@/lib/chronicleAuthorOrders";
import { ChronicleAuthorOrders } from "./ChronicleAuthorOrders";
import type { ChronicleAuthorOrdersState } from "./useChronicleAuthorOrders";

const orders: AuthorOrderRow[] = [
  {
    orderId: "o1",
    before: { kind: "event", eventId: "death" },
    after: { kind: "event", eventId: "crown" },
    rowVersion: 0,
    seen: { before: 1, after: 1 },
  },
  {
    orderId: "o2",
    before: { kind: "scene", sceneId: "trashed" },
    after: { kind: "event", eventId: "gone" },
    rowVersion: 0,
    seen: { before: {}, after: null },
  },
];

function open(
  state: Partial<ChronicleAuthorOrdersState> = {},
  disabled = false,
) {
  const full: ChronicleAuthorOrdersState = {
    orders,
    loadFailed: false,
    busy: false,
    retry: vi.fn(),
    add: vi.fn(async () => true),
    remove: vi.fn(async () => true),
    ...state,
  };
  render(
    <ChronicleAuthorOrders
      state={full}
      events={[
        { id: "death", title: "王の死" },
        { id: "crown", title: "戴冠" },
        { id: "war", title: null },
      ]}
      scenes={[{ id: "departure", title: "出発" }]}
      sceneTitles={new Map([["trashed", "捨てた場面"]])}
      conflictIds={new Set(["o2"])}
      disabled={disabled}
    />,
  );
  return full;
}

const before = () =>
  screen.getByTestId("author-order-before") as HTMLSelectElement;
const after = () =>
  screen.getByTestId("author-order-after") as HTMLSelectElement;
const add = () => screen.getByTestId("author-order-add") as HTMLButtonElement;
const labels = (select: HTMLSelectElement) =>
  [...select.options].map((option) => option.textContent);

afterEach(cleanup);

describe("ChronicleAuthorOrders", () => {
  it("組の両端を題で並べ、消えた端と矛盾を示し、外せる", () => {
    const state = open();
    expect(screen.getByText("前後の登録")).toBeTruthy();
    expect(screen.getByTestId("author-order-o1").textContent).toBe(
      "王の死→戴冠外す",
    );
    expect(screen.getByTestId("author-order-o2").textContent).toBe(
      "場面：捨てた場面→削除した出来事矛盾外す",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "外す：王の死 → 戴冠" }),
    );
    expect(state.remove).toHaveBeenCalledWith(orders[0]);
  });

  it("「後」には同じ端と登録済みの端を出さず、逆向きは出す", () => {
    const state = open();
    expect(add().disabled).toBe(true);
    fireEvent.change(before(), { target: { value: "event:death" } });
    expect(labels(after())).toEqual([
      "出来事を選ぶ",
      "無題のイベント",
      "場面：出発",
    ]);
    fireEvent.change(before(), { target: { value: "event:crown" } });
    expect(labels(after())).toContain("王の死");
    fireEvent.change(after(), { target: { value: "scene:departure" } });
    fireEvent.click(add());
    expect(state.add).toHaveBeenCalledWith(
      { kind: "event", eventId: "crown" },
      { kind: "scene", sceneId: "departure" },
    );
  });

  it("組が無いときと読み込めないときを分けて示す", () => {
    open({ orders: [] });
    expect(screen.getByText("登録した前後はまだありません。")).toBeTruthy();
    cleanup();
    const state = open({ orders: null, loadFailed: true });
    expect(screen.queryByText("登録した前後はまだありません。")).toBeNull();
    expect(before().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "再試行" }));
    expect(state.retry).toHaveBeenCalled();
  });

  it("書き込みの最中は追加も取り外しもできない", () => {
    open({ busy: true });
    expect(before().disabled).toBe(true);
    expect(after().disabled).toBe(true);
    expect(add().disabled).toBe(true);
    expect(
      (
        screen.getByRole("button", {
          name: "外す：王の死 → 戴冠",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("書き込めない間は追加も取り外しもできない", () => {
    open({}, true);
    expect(before().disabled).toBe(true);
    expect(
      (
        screen.getByRole("button", {
          name: "外す：王の死 → 戴冠",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });
});

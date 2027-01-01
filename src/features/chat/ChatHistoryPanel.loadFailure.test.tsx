// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import i18next from "i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "@/test-setup";
import { ChatHistoryPanel } from "./ChatHistoryPanel";
import { useChatHistoryStore } from "./chatHistoryStore";

const list = vi.hoisted(() => vi.fn());
vi.mock("./chatHistoryApi", async (original) => ({
  ...(await original<typeof import("./chatHistoryApi")>()),
  listSessionsWithStats: list,
}));

const failure = () => i18next.t("chat.loadSessionsFailed");
const empty = () => i18next.t("chat.noSessions");

beforeEach(() => {
  list.mockReset();
  list.mockResolvedValue([]);
  useChatHistoryStore.getState().resetForProject();
});

afterEach(cleanup);

describe("会話履歴の読み込みの失敗", () => {
  it("空の履歴と区別して示し、読み直せたら消す", async () => {
    list.mockRejectedValueOnce(new Error("read failed"));
    render(<ChatHistoryPanel />);

    expect(await screen.findByRole("alert")).toHaveTextContent(failure());
    expect(screen.queryByText(empty())).toBeNull();
    expect(screen.queryByText("0 sessions")).toBeNull();

    await act(() => useChatHistoryStore.getState().loadSessions("p"));

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(empty())).toBeInTheDocument();
    expect(screen.getByText("0 sessions")).toBeInTheDocument();
  });

  it("作品の切り替えで取り消された読みは、失敗として示さない", async () => {
    list.mockRejectedValueOnce(
      Object.assign(new Error("cancelled"), { code: "IPC_READ_CANCELLED" }),
    );
    render(<ChatHistoryPanel />);

    expect(await screen.findByText(empty())).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

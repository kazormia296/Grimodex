// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const listEventsMock = vi.fn();
vi.mock("@/features/chronicle/api", () => ({
  listEvents: (...args: unknown[]) => listEventsMock(...args),
}));

import { useTreeStore } from "@/features/tree/treeStore";
import { useRevealCountRequest } from "./revealCountRequest";

describe("useRevealCountRequest (shared across screens)", () => {
  it("answers only for the latest request, even from another screen", async () => {
    useTreeStore.setState({ projectId: "proj-shared", nodes: [] as never });
    let finishFirst: (value: unknown[]) => void = () => {};
    listEventsMock
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishFirst = resolve;
        }),
      )
      .mockResolvedValueOnce([]);
    // 二つの画面（別々の hook の実体）から続けて要求する。
    const first = renderHook(() => useRevealCountRequest());
    const second = renderHook(() => useRevealCountRequest());
    const onFirst = vi.fn();
    const onSecond = vi.fn();
    act(() => {
      first.result.current(["a"], onFirst);
    });
    act(() => {
      second.result.current(["b"], onSecond);
    });
    await waitFor(() => expect(onSecond).toHaveBeenCalledTimes(1));
    await act(async () => {
      finishFirst([]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onFirst).not.toHaveBeenCalled();
    expect(onSecond).toHaveBeenCalledTimes(1);
  });
});

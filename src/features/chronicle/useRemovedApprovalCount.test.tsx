// @vitest-environment happy-dom
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useRemovedApprovalCount } from "./useRemovedApprovalCount";

const listMock = vi.hoisted(() => vi.fn());

vi.mock("@/application/narrative-extraction/nativeApi", async (original) => ({
  ...(await original<
    typeof import("@/application/narrative-extraction/nativeApi")
  >()),
  narrativeExtractionListRedecidableProposals: listMock,
}));

const page = (total: number) => ({
  items: [],
  total,
  nextCursor: null,
  limit: 1,
});

interface Input {
  projectId: string;
  changeKey: string;
}

function renderCount(initial: Input) {
  const events: never[] = [];
  return renderHook(
    ({ projectId, changeKey }: Input) =>
      useRemovedApprovalCount(projectId, true, events, changeKey),
    { initialProps: initial },
  );
}

beforeEach(() => listMock.mockReset());

describe("useRemovedApprovalCount", () => {
  it("reads the total, and re-reads after a change", async () => {
    listMock.mockResolvedValueOnce(page(3)).mockResolvedValue(page(0));
    const view = renderCount({ projectId: "p1", changeKey: "a" });
    expect(view.result.current).toBeNull();
    await waitFor(() => expect(view.result.current).toBe(3));
    expect(listMock).toHaveBeenCalledWith({ projectId: "p1", limit: 1 });

    view.rerender({ projectId: "p1", changeKey: "b" });
    await waitFor(() => expect(view.result.current).toBe(0));
  });

  it("never carries a count into another project or past a failed read", async () => {
    listMock
      .mockResolvedValueOnce(page(3))
      .mockRejectedValueOnce(new Error("no"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const view = renderCount({ projectId: "p1", changeKey: "a" });
    await waitFor(() => expect(view.result.current).toBe(3));

    view.rerender({ projectId: "p2", changeKey: "a" });
    expect(view.result.current).toBeNull();
    await waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(view.result.current).toBeNull();
    view.unmount();
    warn.mockRestore();
  });
});

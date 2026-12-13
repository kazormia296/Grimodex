// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { loadLatestProposedProse } from "@/features/agent-writes/prose";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { useAgentProseStaging } from "./useAgentProseStaging";

vi.mock("@/features/agent-writes/prose", () => ({
  loadLatestProposedProse: vi.fn(async () => null),
}));

it.each([false, true])(
  "失効後の再読込: 最後の DB 照合中に受理した別の提案を優先 (既に消費=%s)",
  async (consumed) => {
    const diff = {
      showProvidedText: vi.fn(),
      accept: vi.fn(),
      rejectOrAbort: vi.fn(),
      getActiveStagingId: () => null,
    };
    const state = useProseStagingStore.getState;
    const view = renderHook(() => useAgentProseStaging(null, "x", diff));
    const old = {
      sceneId: "x",
      stagingId: "p",
      text: "x",
      mode: "insert",
    } as const;
    const next = { ...old, sceneId: "y", stagingId: "q", text: "y" };
    let release!: () => void;
    const read = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(loadLatestProposedProse)
      .mockResolvedValueOnce(old)
      .mockImplementationOnce(async () => {
        await read;
        return old;
      });
    try {
      const calls = vi.mocked(loadLatestProposedProse).mock.calls.length;
      await act(async () => state().requestResurface("x"));
      expect(loadLatestProposedProse).toHaveBeenCalledTimes(calls + 2);
      await act(async () => {
        state().enqueue(next);
        if (consumed) state().clear();
        release();
      });
      expect(state().pending).toBe(consumed ? null : next);
    } finally {
      view.unmount();
      state().clear();
    }
  },
);

// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EventRelationRow, EventRow } from "./api";
import type { ChronicleScope } from "./chronicleScope";

const mocks = vi.hoisted(() => ({
  isElectron: vi.fn(() => true),
  read: vi.fn(),
}));
vi.mock("@/lib/tauri", () => ({ isElectron: mocks.isElectron }));
vi.mock("@/lib/chronicleTemporalInputs", () => ({
  readChronicleTemporalInputs: mocks.read,
}));

import { useChronicleTemporalInputs } from "./useChronicleTemporalInputs";

const scope: ChronicleScope = {
  workspacePath: "/workspace",
  openRevision: 1,
  projectId: "project",
};
const inputs = { projectId: "project", scenes: [], events: [], calendar: null };
const relation: EventRelationRow = { causeId: "cause", effectId: "effect" };
const event = (version: number): EventRow => ({
  id: "event",
  projectId: "project",
  title: "event",
  note: null,
  detail: null,
  ordinal: "a0",
  primaryCodexId: null,
  locationCodexId: null,
  startTime: null,
  endTime: null,
  startMinute: null,
  endMinute: null,
  startGranularity: "none",
  endGranularity: "none",
  precision: "exact",
  kind: "generic",
  secret: false,
  revealSceneId: null,
  laneGroup: null,
  version,
  createdAt: "now",
  updatedAt: "now",
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isElectron.mockReturnValue(true);
  mocks.read.mockResolvedValue(inputs);
});

describe("useChronicleTemporalInputs", () => {
  it("returns the read result with existing relations and only reads on open/close", async () => {
    const { result, unmount } = renderHook(() =>
      useChronicleTemporalInputs(scope, true, [event(1)], [relation]),
    );
    await waitFor(() => expect(result.current.inputs).toBe(inputs));
    expect(result.current.relations).toEqual([relation]);
    unmount();
    expect(mocks.read).toHaveBeenCalledExactlyOnceWith("/workspace", "project");
    expect(mocks.read.mock.calls).toEqual([["/workspace", "project"]]);
  });

  it("reads again when the event list version changes", async () => {
    const { result, rerender } = renderHook(
      ({ version }) =>
        useChronicleTemporalInputs(scope, true, [event(version)], [relation]),
      { initialProps: { version: 1 } },
    );
    await waitFor(() => expect(result.current.inputs).toBe(inputs));
    await act(async () => rerender({ version: 2 }));
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(2));
    expect(result.current.relations).toEqual([relation]);
    expect(mocks.read.mock.calls).toEqual([
      ["/workspace", "project"],
      ["/workspace", "project"],
    ]);
  });

  it("does not invoke the native read in the browser mock", () => {
    mocks.isElectron.mockReturnValue(false);
    renderHook(() => useChronicleTemporalInputs(scope, true, [event(1)], []));
    expect(mocks.read).not.toHaveBeenCalled();
  });
});

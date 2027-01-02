// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EventRelationRow, EventRow } from "./api";
import type { ChronicleScope } from "./chronicleScope";

const mocks = vi.hoisted(() => ({
  isElectron: vi.fn(() => true),
  invoke: vi.fn(),
  read: vi.fn(),
}));
const apiMocks = vi.hoisted(() => ({
  listEvents: vi.fn(),
  listSceneEvents: vi.fn(),
  listEventRelations: vi.fn(),
  listEventParticipantsForProject: vi.fn(),
}));
vi.mock("./api", () => apiMocks);
vi.mock("@/lib/tauri", () => ({
  isElectron: mocks.isElectron,
  invoke: mocks.invoke,
}));
vi.mock("@/lib/chronicleTemporalInputs", () => ({
  readChronicleTemporalInputs: mocks.read,
}));

import { useChronicleTemporalInputs } from "./useChronicleTemporalInputs";
import { useChronicleQuery } from "./useChronicleQuery";

const scope: ChronicleScope = {
  workspacePath: "/workspace",
  openRevision: 1,
  projectId: "project",
};
const inputs = { projectId: "project", scenes: [], events: [], calendar: null };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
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
  apiMocks.listEvents.mockResolvedValue([]);
  apiMocks.listSceneEvents.mockResolvedValue([]);
  apiMocks.listEventRelations.mockResolvedValue([]);
  apiMocks.listEventParticipantsForProject.mockResolvedValue([]);
});

describe("useChronicleTemporalInputs", () => {
  it("returns the read result with existing relations and only reads on open/close", async () => {
    const { result, unmount } = renderHook(() =>
      useChronicleTemporalInputs(scope, true, [event(1)], [relation]),
    );
    await waitFor(() => expect(result.current.inputs).toBe(inputs));
    expect(result.current.relations).toEqual([relation]);
    unmount();
    expect(mocks.read.mock.calls).toEqual([["/workspace", "project"]]);
    expect(mocks.invoke.mock.calls).toEqual([]);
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

  it("ignores an older read that resolves after the latest event version", async () => {
    const oldRead = deferred<typeof inputs>();
    const middleRead = deferred<typeof inputs>();
    const latestInputs = { ...inputs, projectId: "latest" };
    const latestRead = deferred<typeof inputs>();
    mocks.read
      .mockImplementationOnce(() => oldRead.promise)
      .mockImplementationOnce(() => middleRead.promise)
      .mockImplementationOnce(() => latestRead.promise);

    const { result, rerender } = renderHook(
      ({ version }) =>
        useChronicleTemporalInputs(scope, true, [event(version)], [relation]),
      { initialProps: { version: 1 } },
    );
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(1));
    rerender({ version: 2 });
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(2));
    rerender({ version: 3 });
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(3));

    await act(async () => latestRead.resolve(latestInputs));
    expect(result.current.inputs).toBe(latestInputs);
    await act(async () => oldRead.resolve(inputs));
    expect(result.current.inputs).toBe(latestInputs);
  });

  it("does not read when disabled and returns null", () => {
    const { result } = renderHook(() =>
      useChronicleTemporalInputs(scope, false, [event(1)], []),
    );
    expect(mocks.read).not.toHaveBeenCalled();
    expect(result.current.inputs).toBeNull();
  });

  it("does not read without a scope", () => {
    const { result } = renderHook(() =>
      useChronicleTemporalInputs(null, true, [event(1)], []),
    );
    expect(mocks.read).not.toHaveBeenCalled();
    expect(result.current.inputs).toBeNull();
  });

  it("reports a read error and clears the result for the changed event version", async () => {
    const { result, rerender } = renderHook(
      ({ version }) =>
        useChronicleTemporalInputs(scope, true, [event(version)], []),
      { initialProps: { version: 1 } },
    );
    await waitFor(() => expect(result.current.inputs).toBe(inputs));
    mocks.read.mockRejectedValueOnce(new Error("temporal read failed"));
    rerender({ version: 2 });
    await waitFor(() =>
      expect(result.current.error?.message).toBe("temporal read failed"),
    );
    expect(result.current.inputs).toBe(inputs);
  });

  it("reloads when a scene's temporal value changes without a version change", async () => {
    const dated = { ...event(1), id: "scene:one", startTime: 10 };
    const { result, rerender } = renderHook(
      ({ startTime }) =>
        useChronicleTemporalInputs(scope, true, [{ ...dated, startTime }], []),
      { initialProps: { startTime: 10 } },
    );
    await waitFor(() => expect(result.current.inputs).toBe(inputs));
    rerender({ startTime: 11 });
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(2));
    expect(result.current.inputs).toBe(inputs);
  });

  it("does not invoke the native read in the browser mock", () => {
    mocks.isElectron.mockReturnValue(false);
    renderHook(() => useChronicleTemporalInputs(scope, true, [event(1)], []));
    expect(mocks.read).not.toHaveBeenCalled();
  });
});

describe("useChronicleQuery temporal data", () => {
  it("returns temporal data only after an enabled query has a fresh snapshot", async () => {
    let enabled = false;
    let revisionCounter = 0;
    const { result, rerender } = renderHook(() =>
      useChronicleQuery({
        scope,
        enabled,
        reloadKey: 0,
        revisionCounter,
      }),
    );
    expect(mocks.read).not.toHaveBeenCalled();
    expect(result.current.temporal.inputs).toBeNull();
    const temporalInputs = {
      projectId: "project",
      scenes: [],
      events: [],
      calendar: null,
    };
    mocks.read.mockResolvedValue(temporalInputs);

    enabled = true;
    rerender();
    await waitFor(() => expect(result.current.isSnapshotFresh).toBe(true));
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(result.current.temporal.inputs).toBe(temporalInputs),
    );

    revisionCounter = 1;
    rerender();
    expect(result.current.isSnapshotFresh).toBe(false);
    expect(mocks.read).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.current.isSnapshotFresh).toBe(true));
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(2));
  });
});

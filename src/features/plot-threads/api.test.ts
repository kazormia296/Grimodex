import { describe, it, expect, vi } from "vitest";
import { nativeSqlPolicyV3 } from "../../../electron/main/d2aSqlPolicyFixture";
import { createProfileEgressGate } from "../../../electron/main/profileEgress";
import {
  dispatchInvoke,
  toErrorString,
  type CommandArgs,
  type NapiBackendLike,
} from "../../../electron/shared/ipcContract";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  listPlotThreadPlans,
  normalizeThread,
  normalizeLink,
  normalizeBranch,
} from "./api";
import { usePlotThreadStore } from "./plotThreadStore";

it("制限中は予定の一覧が空になり、予定のある筋の通常削除は拒まれる", async ({
  onTestFinished,
}) => {
  const projectId = getCurrentProjectId();
  const thread = normalizeThread({
    id: "t",
    projectId,
    name: "Thread",
    createdAt: "x",
    updatedAt: "x",
  });
  // 通常削除での照合と予定の残存は Rust の profile_egress_thread_delete で検証する。
  const message =
    "PLOT_THREAD_DELETE_PRECONDITION_FAILED: thread plans changed since snapshot";
  const deleteSnapshot = vi.fn().mockRejectedValue(new Error(message));
  const backend = {
    initializeProfileEgress: async () =>
      JSON.stringify({
        profileId: "profile-1",
        callerEpoch: 1,
        restricted: true,
        handlesInvalidated: true,
        inFlightStopped: true,
        sqlPolicy: nativeSqlPolicyV3(),
      }),
    registerProfileEgressCaller: vi.fn(),
    invalidateProfileEgressCallers: vi.fn(),
    plotThreadList: async () => JSON.stringify([thread]),
    plotThreadPlanList: async () =>
      JSON.stringify([{ id: "a", thread_id: thread.id, version: 0 }]),
    plotThreadListLinks: async () => "[]",
    dbExecute: async () => JSON.stringify({ rows: [] }),
    plotThreadDeleteSnapshot: deleteSnapshot,
  } as unknown as NapiBackendLike;
  const gate = await createProfileEgressGate(backend);
  expect(gate.restricted).toBe(true);
  const callerIdentity = gate.issueCallerIdentity(1);
  const refusals: string[] = [];
  const invoke = async (command: string, args: CommandArgs) => {
    const dispatched = { ...args, callerIdentity };
    try {
      gate.assertInvoke(command, dispatched);
    } catch (error) {
      const reason = toErrorString(error);
      refusals.push(reason);
      return { ok: false, error: reason };
    }
    return dispatchInvoke(command, dispatched, { backend, shell: {} });
  };
  vi.stubGlobal("window", { grimodex: { invoke, listen: () => () => {} } });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    usePlotThreadStore.setState(usePlotThreadStore.getInitialState(), true);
  });

  await expect(listPlotThreadPlans(projectId)).resolves.toEqual([]);
  expect(refusals).toEqual([
    "D2A_EGRESS_DENIED: unclassified: route plot_thread_plan_list is unavailable in profile local-only mode",
  ]);

  const state = usePlotThreadStore.getState;
  state().resetForProject(projectId);
  await state().load(projectId);
  expect(state().plans).toEqual([]);
  await expect(state().deleteThread(thread.id)).rejects.toMatchObject({
    command: "plot_thread_delete_snapshot",
    outcome: "failed",
    message,
  });
  expect(deleteSnapshot).toHaveBeenCalledWith(
    expect.objectContaining({ projectId, thread, links: [], branches: [] }),
  );
  expect(state().threads).toEqual([thread]);
});

describe("plot-threads api normalization", () => {
  it("normalizes a snake_case DB thread row into camelCase", () => {
    const row = {
      id: "t1",
      project_id: "p1",
      name: "復讐の糸",
      color: "#c33",
      description: null,
      sort_order: "a0",
      created_at: "2026-06-22T00:00:00Z",
      updated_at: "2026-06-22T00:00:00Z",
    };
    expect(normalizeThread(row)).toEqual({
      id: "t1",
      projectId: "p1",
      name: "復讐の糸",
      color: "#c33",
      description: null,
      sortOrder: "a0",
      startNodeId: null,
      endNodeId: null,
      version: 0,
      createdAt: "2026-06-22T00:00:00Z",
      updatedAt: "2026-06-22T00:00:00Z",
    });
  });

  it("normalizes a camelCase invoke thread row too", () => {
    const row = { id: "t1", projectId: "p1", name: "x", sortOrder: "a1" };
    const out = normalizeThread(row);
    expect(out.projectId).toBe("p1");
    expect(out.sortOrder).toBe("a1");
    expect(out.color).toBeNull();
  });

  it("falls back to defaults for a missing thread sortOrder", () => {
    expect(normalizeThread({ id: "t1" }).sortOrder).toBe("a0");
  });

  it("normalizes start/end span override from snake_case and camelCase", () => {
    expect(
      normalizeThread({ id: "t1", start_node_id: "s1", end_node_id: "s9" }),
    ).toMatchObject({ startNodeId: "s1", endNodeId: "s9" });
    expect(normalizeThread({ id: "t1", startNodeId: "s2" })).toMatchObject({
      startNodeId: "s2",
      endNodeId: null,
    });
  });

  it("normalizes a snake_case link row and defaults phaseType", () => {
    const row = {
      id: "l1",
      thread_id: "t1",
      node_id: "s1",
      phase_type: "climax",
      note: null,
      sort_order: null,
    };
    expect(normalizeLink(row)).toMatchObject({
      id: "l1",
      threadId: "t1",
      nodeId: "s1",
      phaseType: "climax",
      note: null,
      sortOrder: null,
    });
    expect(normalizeLink({ id: "l2" }).phaseType).toBe("develop");
  });

  it("normalizes a snake_case branch row and defaults kind", () => {
    const row = {
      id: "b1",
      project_id: "p1",
      from_thread_id: "t1",
      to_thread_id: "t2",
      at_node_id: "s1",
      kind: "merge",
    };
    expect(normalizeBranch(row)).toEqual({
      id: "b1",
      projectId: "p1",
      fromThreadId: "t1",
      toThreadId: "t2",
      atNodeId: "s1",
      kind: "merge",
      semanticKey: "t1|t2|s1|merge",
      version: 0,
      createdAt: "",
      updatedAt: "",
    });
    // camelCase（invoke 戻り値）も受ける
    expect(
      normalizeBranch({ id: "b2", fromThreadId: "tA", toThreadId: "tB" }),
    ).toMatchObject({ fromThreadId: "tA", toThreadId: "tB", kind: "branch" });
  });
});

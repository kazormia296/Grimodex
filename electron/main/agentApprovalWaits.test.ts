import { expect, it } from "vitest";
import {
  createAgentApprovalWaits,
  type AgentApprovalWaitEntry,
} from "./agentApprovalWaits.js";

const entry: AgentApprovalWaitEntry = {
  senderId: 42,
  projectId: "project",
  executionId: "execution",
  toolCallId: "call",
  resolve: () => "unknown",
  getAwaiting: () => null,
};

it("keeps the first owner of an ID until it is dropped", () => {
  const waits = createAgentApprovalWaits({ now: () => 0 });
  const other = { ...entry, senderId: 43 };
  expect(waits.register("first", entry)).toBe(true);
  expect(waits.register("first", other)).toBe(false);
  expect(waits.size).toBe(1);
  expect(waits.get("first")).toBe(entry);
  waits.drop("first");
  expect(waits.get("first")).toBeUndefined();
  expect(waits.size).toBe(0);
  expect(waits.register("first", other)).toBe(true);
  expect(waits.get("first")).toBe(other);
});

it("expires entries after 31 minutes by default during get", () => {
  let time = 0;
  const waits = createAgentApprovalWaits({ now: () => time });
  waits.register("first", entry);
  time = 31 * 60_000 - 1;
  expect(waits.get("first")).toBe(entry);
  time++;
  expect(waits.get("first")).toBeUndefined();
  expect(waits.size).toBe(0);
});

it("sweeps expired entries before registering an ID again", () => {
  let time = 0;
  const waits = createAgentApprovalWaits({ now: () => time, ttlMs: 10 });
  waits.register("first", entry);
  waits.register("second", entry);
  time = 10;
  expect(waits.register("first", entry)).toBe(true);
  expect(waits.size).toBe(1);
  time = 20;
  waits.sweep();
  expect(waits.size).toBe(0);
});

it("evicts the oldest registration even after reading it", () => {
  const waits = createAgentApprovalWaits({ now: () => 0, max: 2 });
  waits.register("first", entry);
  waits.register("second", entry);
  expect(waits.register("first", entry)).toBe(false);
  expect(waits.get("first")).toBe(entry);
  expect(waits.register("third", entry)).toBe(true);
  expect(waits.size).toBe(2);
  expect(waits.get("first")).toBeUndefined();
  expect(waits.get("second")).toBe(entry);
  expect(waits.get("third")).toBe(entry);
});

it.each([NaN, Infinity, -Infinity, new Error("clock")])(
  "fails closed while the clock is unavailable (%s)",
  (failure) => {
    const waits = createAgentApprovalWaits({
      now: () => {
        if (failure instanceof Error) throw failure;
        return failure;
      },
    });
    expect(waits.register("first", entry)).toBe(false);
    expect(waits.get("first")).toBeUndefined();
    expect(() => waits.sweep()).not.toThrow();
    expect(waits.size).toBe(0);
  },
);

it("finds one wait by sender, project and call ids, and none when two match", () => {
  let clock = 0;
  const waits = createAgentApprovalWaits({ now: () => clock, ttlMs: 10 });
  const byCall = {
    senderId: 42,
    projectId: "project",
    executionId: "execution",
    toolCallId: "call",
  };
  expect(waits.register("first", entry)).toBe(true);
  expect(waits.findByCall(byCall)).toBe(entry);
  for (const other of [
    { senderId: 43 },
    { projectId: "other" },
    { executionId: "other" },
    { toolCallId: "other" },
  ]) {
    expect(waits.findByCall({ ...byCall, ...other })).toBeUndefined();
  }
  expect(waits.register("second", { ...entry })).toBe(true);
  expect(waits.findByCall(byCall)).toBeUndefined();
  waits.drop("second");
  expect(waits.findByCall(byCall)).toBe(entry);
  clock = 10;
  expect(waits.findByCall(byCall)).toBeUndefined();
});

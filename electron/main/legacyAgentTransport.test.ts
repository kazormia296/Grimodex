import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  LegacyAgentTransportTracker,
  type LegacyTransportScope,
} from "./legacyAgentTransport.js";

const scope: LegacyTransportScope = {
  runId: "run",
  projectId: "p",
  senderId: 12,
  operationId: "turn",
  executionId: "exec-a",
};
function sender() {
  return Object.assign(new EventEmitter(), { isDestroyed: () => false });
}

describe("legacy Native send settlement", () => {
  it("keeps a lost sender's Native rejection separate from a concurrent sender's reply", async () => {
    const tracker = new LegacyAgentTransportTracker();
    const a = sender(),
      b = sender(),
      report = vi.fn();
    const first = tracker.observe(
      a,
      { runId: scope.runId },
      scope,
      () => true,
      report,
    );
    const peer = tracker.observe(
      b,
      { runId: "other" },
      {
        ...scope,
        runId: "other",
        senderId: 15,
        operationId: "peer",
        executionId: "exec-b",
      },
      () => true,
      report,
    );
    let rejectNative!: (err: Error) => void;
    const result = first.send(
      () =>
        new Promise((_resolve, reject) => {
          rejectNative = reject;
        }),
    );
    a.emit("destroyed");
    expect(first.current()).toBe(false);
    expect(peer.current()).toBe(true);
    expect(await peer.send(async () => "peer response")).toBe("peer response");
    expect(report).not.toHaveBeenCalled();
    rejectNative(new Error("AI_REQUEST_STOPPED_BY_USER"));
    await expect(result).rejects.toThrow("AI_REQUEST_STOPPED_BY_USER");
    expect(report).toHaveBeenCalledExactlyOnceWith(scope);
    first.release();
    peer.release();
  });

  it("does not report Native settlement when starting the call threw synchronously", async () => {
    const s = sender();
    const report = vi.fn();
    const lease = new LegacyAgentTransportTracker().observe(
      s,
      { runId: scope.runId },
      scope,
      () => true,
      report,
    );
    await expect(
      lease.send(() => {
        s.emit("destroyed");
        throw new Error("invalid Native argument");
      }),
    ).rejects.toThrow("invalid Native argument");
    expect(report).not.toHaveBeenCalled();
    lease.release();
  });

  it("does not report a send that never reached Native, and detaches navigation listeners", async () => {
    const s = sender(),
      report = vi.fn(),
      start = vi.fn(async () => "reply");
    const tracker = new LegacyAgentTransportTracker();
    const binding = { runId: scope.runId };
    const lease = tracker.observe(s, binding, scope, () => true, report);
    s.emit("did-start-navigation", { isMainFrame: false });
    s.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    expect(lease.current()).toBe(true);
    s.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: false,
    });
    await expect(lease.send(start)).rejects.toThrow(
      "AGENT_RUN_TRANSPORT_SCOPE_LOST",
    );
    expect(start).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    lease.release();
    expect(s.listenerCount("did-start-navigation")).toBe(0);
    const reopened = tracker.observe(s, binding, scope, () => true, report);
    await expect(reopened.send(start)).rejects.toThrow(
      "AGENT_RUN_TRANSPORT_SCOPE_LOST",
    );
    reopened.release();
    const newRun = tracker.observe(
      s,
      { runId: scope.runId },
      scope,
      () => true,
      report,
    );
    await expect(newRun.send(start)).resolves.toBe("reply");
    newRun.release();
  });
});

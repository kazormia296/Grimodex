// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import { IpcInvokeError, type IpcInvokeErrorCode } from "@/lib/tauri";
import {
  LIFECYCLE_TRACE_EVENT_NAME,
  LIFECYCLE_TRACE_OPT_IN_KEY,
  beginLifecycleTransition,
  describeSwitchError,
  describeSwitchErrorKind,
  reportWorkspaceSwitchFailure,
  subscribeLifecycleTrace,
  type LifecycleSwitchFailure,
  type LifecycleTraceEvent,
} from "./lifecycleTrace";

const FAILURE: LifecycleSwitchFailure = {
  outcome: "threw",
  errorName: "StrictQuiescenceError",
  errorCode: null,
  errorKind: "other",
  view: "launcher",
  switchInProgress: false,
  leaseAcquired: true,
  projectLoadGateAcquired: false,
  nativeOpenRequested: false,
  swapDone: false,
  saveRefused: false,
  panelCloseBlocked: false,
};

const INPUT = {
  kind: "workspace" as const,
  from: { workspacePath: "/a", workspaceOpenRevision: 1, projectId: null },
  to: { workspacePath: "/b", workspaceOpenRevision: null, projectId: null },
};

describe("reportWorkspaceSwitchFailure", () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, LIFECYCLE_TRACE_OPT_IN_KEY);
  });

  it("publishes nothing without the opt-in key, on the stream or the window", () => {
    const seen: LifecycleTraceEvent[] = [];
    const unsubscribe = subscribeLifecycleTrace((event) => {
      seen.push(event);
    });
    const onWindow = vi.fn();
    window.addEventListener(LIFECYCLE_TRACE_EVENT_NAME, onWindow);
    try {
      reportWorkspaceSwitchFailure(INPUT, FAILURE);
      expect(seen).toEqual([]);
      expect(onWindow).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(LIFECYCLE_TRACE_EVENT_NAME, onWindow);
      unsubscribe();
    }
  });

  it("publishes one switch-failed event that carries only the fixed report", () => {
    Object.assign(globalThis, { [LIFECYCLE_TRACE_OPT_IN_KEY]: true });
    const seen: LifecycleTraceEvent[] = [];
    const unsubscribe = subscribeLifecycleTrace((event) => {
      seen.push(event);
    });
    try {
      reportWorkspaceSwitchFailure(INPUT, FAILURE);
      expect(seen).toHaveLength(1);
      const [event] = seen;
      expect(event.phase).toBe("switch-failed");
      expect(event.kind).toBe("workspace");
      expect(event.to.workspacePath).toBe("/b");
      expect(event.failure).toEqual(FAILURE);
      expect(Object.keys(event.failure ?? {}).sort()).toEqual(
        Object.keys(FAILURE).sort(),
      );
    } finally {
      unsubscribe();
    }
  });

  it("leaves a successful transition's events without any failure field", () => {
    Object.assign(globalThis, { [LIFECYCLE_TRACE_OPT_IN_KEY]: true });
    const seen: LifecycleTraceEvent[] = [];
    const unsubscribe = subscribeLifecycleTrace((event) => {
      seen.push(event);
    });
    try {
      const trace = beginLifecycleTransition(INPUT);
      trace.advance("quiescence-started");
      trace.advance("new-scope-hydrated");
      expect(seen.map((event) => event.phase)).toEqual([
        "switch-requested",
        "quiescence-started",
        "new-scope-hydrated",
      ]);
      expect(seen.every((event) => !("failure" in event))).toBe(true);
    } finally {
      unsubscribe();
    }
  });
});

describe("describeSwitchError", () => {
  it("reads the name and the leading code, never the message text", () => {
    expect(
      describeSwitchError(new Error("WORKSPACE_SWITCHING: /home/x/secret")),
    ).toEqual({ errorName: "Error", errorCode: "WORKSPACE_SWITCHING" });
    expect(
      describeSwitchError(new TypeError("no code here /tmp/secret")),
    ).toEqual({ errorName: "TypeError", errorCode: null });
    const named = new Error("A");
    named.name = "bad name/with path";
    expect(describeSwitchError(named)).toEqual({
      errorName: "unsafe",
      errorCode: null,
    });
    expect(describeSwitchError("plain string /tmp/secret")).toEqual({
      errorName: null,
      errorCode: null,
    });
    expect(describeSwitchError(undefined)).toEqual({
      errorName: null,
      errorCode: null,
    });
  });
});

describe("describeSwitchErrorKind", () => {
  it("names a listed IPC code through the database client's wrapper, and nothing else", () => {
    const ipc = new IpcInvokeError("db_execute", {
      code: "WORKSPACE_SWITCHING",
      message: "/home/x/secret",
      retryable: true,
      outcome: "failed",
    });
    const wrapped = new DrizzleQueryError("select 1", [], ipc);
    expect(describeSwitchError(wrapped)).toEqual({
      errorName: "Error",
      errorCode: null,
    });
    expect(describeSwitchErrorKind(wrapped, null)).toBe("WORKSPACE_SWITCHING");
    expect(describeSwitchErrorKind(ipc, null)).toBe("WORKSPACE_SWITCHING");
    const unlisted = new IpcInvokeError("db_execute", {
      code: "NOT_LISTED" as unknown as IpcInvokeErrorCode,
      message: "/tmp/secret",
      retryable: false,
      outcome: "failed",
    });
    expect(describeSwitchErrorKind(unlisted, null)).toBe("ipc_error");
    expect(describeSwitchErrorKind(new TypeError("/tmp/secret"), null)).toBe(
      "other",
    );
    expect(describeSwitchErrorKind("/tmp/secret", null)).toBe("unknown");
    // A named interruption wins over the error it was thrown with.
    expect(describeSwitchErrorKind(wrapped, "superseded")).toBe("superseded");
  });
});

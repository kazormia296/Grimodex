import { describe, expect, it, vi } from "vitest";
import type { Envelope } from "../shared/ipcContract.js";
import type { WorkspaceRestoreLifecycleSnapshot } from "../shared/workspaceRestoreOutcome.js";
import { classifyWorkspaceSwitchOutcome } from "./workspaceSwitchOutcome.js";

// Same Ready fixture as the successful Open result in profileEgress.test.ts.
const opened = {
  schemaVersion: 1,
  revision: 6,
  status: "ready",
  bindingToken: "opened-binding",
  activation: "ready",
} as const;
const before = { bindingToken: "bnd-old" };
const oldReady = { ...opened, bindingToken: before.bindingToken };
const transition = {
  ...oldReady,
  status: "transition",
  activation: "none",
} as const;
const recovery = {
  ...opened,
  status: "recovery-required",
  activation: "requires-open",
} as const;
const closed = {
  ...opened,
  status: "closed",
  activation: "none",
  bindingToken: null,
} as const;
const openResult = { status: "ready", lifecycle: opened };
const error = `recovery-required at /test/workspace (${before.bindingToken})`;

describe("classifyWorkspaceSwitchOutcome", () => {
  it.each([
    [
      "ready JSON (profileEgress fixture)",
      JSON.stringify(openResult),
      "retired",
    ],
    ["migrated object", { ...openResult, status: "migrated" }, "retired"],
    [
      "zero revision",
      { ...openResult, lifecycle: { ...opened, revision: 0 } },
      "retired",
    ],
    ["recovery-required", { status: "recovery-required" }, "retired"],
    ["safe-mode", { status: "safe-mode" }, "retired"],
  ])(
    "classifies open_workspace %s without a snapshot",
    async (_name, value, expected) => {
      const readSnapshot = vi.fn(async () => undefined);
      await expect(
        classifyWorkspaceSwitchOutcome({
          command: "open_workspace",
          envelope: { ok: true, value },
          before,
          readSnapshot,
        }),
      ).resolves.toBe(expected);
      expect(readSnapshot).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["missing lifecycle", { status: "ready" }],
    [
      "wrong schema",
      { ...openResult, lifecycle: { ...opened, schemaVersion: 2 } },
    ],
    [
      "non-ready lifecycle",
      { ...openResult, lifecycle: { ...opened, status: "transition" } },
    ],
    [
      "non-ready activation",
      { ...openResult, lifecycle: { ...opened, activation: "requires-open" } },
    ],
    [
      "empty binding token",
      { ...openResult, lifecycle: { ...opened, bindingToken: "" } },
    ],
    [
      "blank binding token",
      { ...openResult, lifecycle: { ...opened, bindingToken: " " } },
    ],
    [
      "negative revision",
      { ...openResult, lifecycle: { ...opened, revision: -1 } },
    ],
    [
      "fractional revision",
      { ...openResult, lifecycle: { ...opened, revision: 1.5 } },
    ],
    [
      "unsafe revision",
      {
        ...openResult,
        lifecycle: { ...opened, revision: Number.MAX_SAFE_INTEGER + 1 },
      },
    ],
    ["unknown status", { ...openResult, status: "unknown" }],
    ["invalid JSON", error],
    ["null", null],
  ])("uses the snapshot for open_workspace with %s", async (_name, value) => {
    const readSnapshot = vi.fn(async () => oldReady);
    await expect(
      classifyWorkspaceSwitchOutcome({
        command: "open_workspace",
        envelope: { ok: true, value },
        before,
        readSnapshot,
      }),
    ).resolves.toBe("intact");
    expect(readSnapshot).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "activated",
      {
        status: "activated",
        operationOutcome: "failed",
        contentEffect: "retained",
        lifecycle: opened,
        activation: "ready",
        reasonCode: "restore-failed-after-authority-activation",
      },
      "retired",
    ],
    [
      "restored JSON",
      JSON.stringify({
        status: "restored",
        operationOutcome: "succeeded",
        contentEffect: "replaced",
        lifecycle: opened,
        activation: "ready",
      }),
      "retired",
    ],
    [
      "recovery-required",
      {
        status: "recovery-required",
        operationOutcome: "unknown",
        contentEffect: "none",
        lifecycle: recovery,
        reasonCode: "restore-operation-recovery-required",
      },
      "retired",
    ],
    [
      "closed",
      {
        status: "closed",
        operationOutcome: "unknown",
        contentEffect: "none",
        lifecycle: closed,
        reasonCode: "workspace-closed-during-restore",
      },
      "retired",
    ],
  ])(
    "classifies restore_backup %s without a snapshot",
    async (_name, value, expected) => {
      const readSnapshot = vi.fn(async () => undefined);
      await expect(
        classifyWorkspaceSwitchOutcome({
          command: "restore_backup",
          envelope: { ok: true, value },
          before,
          readSnapshot,
        }),
      ).resolves.toBe(expected);
      expect(readSnapshot).not.toHaveBeenCalled();
    },
  );

  describe.each([
    ["open_workspace", { status: "not-admitted" }],
    [
      "restore_backup",
      {
        status: "not-admitted",
        operationOutcome: "unknown",
        contentEffect: "none",
        lifecycle: transition,
        reasonCode: "lifecycle-active-operations",
      },
    ],
    [
      "restore_backup",
      {
        status: "unchanged",
        operationOutcome: "failed",
        contentEffect: "none",
        lifecycle: oldReady,
      },
    ],
  ] as const)("%s snapshot confirmation", (command, value) => {
    it.each([
      ["same ready token", oldReady, "intact"],
      ["different ready token", opened, "retired"],
      ["recovery-required", recovery, "retired"],
      ["closed", closed, "retired"],
      ["transition", transition, "unknown"],
      ["unreadable", undefined, "unknown"],
    ] as const)(
      `uses the %s snapshot for ${value.status}`,
      async (name, snapshot, expected) => {
        const readSnapshot = vi.fn(async () => {
          if (name === "unreadable") throw new Error(error);
          return snapshot;
        });
        await expect(
          classifyWorkspaceSwitchOutcome({
            command,
            envelope: { ok: true, value },
            before,
            readSnapshot,
          }),
        ).resolves.toBe(expected);
        expect(readSnapshot).toHaveBeenCalledOnce();
      },
    );
  });

  it.each([
    [
      "invalid restore outcome",
      "restore_backup",
      { ok: true, value: { status: "restored" } },
    ],
    [
      "recovery candidate ok null",
      "restore_recovery_candidate",
      { ok: true, value: null },
    ],
    [
      "recovery candidate ok unknown value",
      "restore_recovery_candidate",
      { ok: true, value: openResult },
    ],
    [
      "recovery candidate error",
      "restore_recovery_candidate",
      { ok: false, error },
    ],
    ["open error", "open_workspace", { ok: false, error }],
    ["restore error", "restore_backup", { ok: false, error: "not-admitted" }],
  ] as const)("uses the snapshot for %s", async (_name, command, envelope) => {
    const readSnapshot = vi.fn(async () => oldReady);
    await expect(
      classifyWorkspaceSwitchOutcome({
        command,
        envelope,
        before,
        readSnapshot,
      }),
    ).resolves.toBe("intact");
    expect(readSnapshot).toHaveBeenCalledOnce();
  });

  it.each([
    ["ready with the same token", oldReady, before, "intact"],
    ["ready with a different token", opened, before, "retired"],
    ["ready with no prior token", opened, { bindingToken: null }, "retired"],
    [
      "ready with no token on either side",
      { ...opened, bindingToken: null },
      { bindingToken: null },
      "unknown",
    ],
    [
      "ready with an empty token",
      { ...opened, bindingToken: "" },
      before,
      "unknown",
    ],
    [
      "ready with an empty token while the previous token is also empty",
      { ...opened, bindingToken: "" },
      { bindingToken: "" },
      "unknown",
    ],
    ["recovery-required", recovery, before, "retired"],
    ["closed", closed, before, "retired"],
    ["transition", transition, before, "unknown"],
    [
      "unrecognized status",
      {
        ...opened,
        status: "unexpected" as WorkspaceRestoreLifecycleSnapshot["status"],
      },
      before,
      "unknown",
    ],
    ["undefined", undefined, before, "unknown"],
  ] as const)(
    "classifies a snapshot of %s",
    async (_name, snapshot, prior, expected) => {
      const readSnapshot = vi.fn(async () => snapshot);
      await expect(
        classifyWorkspaceSwitchOutcome({
          command: "open_workspace",
          envelope: { ok: false, error },
          before: prior,
          readSnapshot,
        }),
      ).resolves.toBe(expected);
      expect(readSnapshot).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [
      "throws synchronously",
      () => {
        throw new Error(error);
      },
    ],
    [
      "rejects",
      async () => {
        throw new Error(error);
      },
    ],
  ] as const)(
    "returns only unknown when the snapshot read %s",
    async (_name, read) => {
      const readSnapshot = vi.fn(read);
      const envelope: Envelope = { ok: false, error };
      await expect(
        classifyWorkspaceSwitchOutcome({
          command: "restore_recovery_candidate",
          envelope,
          before,
          readSnapshot,
        }),
      ).resolves.toBe("unknown");
      expect(readSnapshot).toHaveBeenCalledOnce();
    },
  );
});

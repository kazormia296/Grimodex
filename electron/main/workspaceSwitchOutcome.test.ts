import { afterEach, describe, expect, it, vi } from "vitest";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import { PANEL_WINDOWS_STILL_OPEN_MESSAGE } from "../shared/panelWorkspaceSwitchError.js";
import type { WorkspaceRestoreLifecycleSnapshot } from "../shared/workspaceRestoreOutcome.js";
import * as agentRun from "./agentRunSwitchCoordinator.js";
import { registerIpcRouter } from "./ipc.js";
import { createPanelWorkspaceFollow } from "./panelWorkspaceFollow.js";
import {
  classifyWorkspaceSwitchOutcome,
  prepareUnsettledSaveRefusal,
} from "./workspaceSwitchOutcome.js";

const handlers = vi.hoisted(
  () => new Map<string, (...args: unknown[]) => Promise<Envelope>>(),
);
vi.mock("electron", () => ({
  app: { isPackaged: true },
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: { handle: handlers.set.bind(handlers) },
}));
vi.mock("./shellCommands.js", () => ({
  buildShellCommandHandlers: () => ({}),
  registerShellBridgeHandlers: vi.fn(),
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: vi.fn(),
  hasPanelWindow: vi.fn(),
  openPanelWindow: vi.fn(),
}));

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

describe("切替の決着と別窓の受付", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    handlers.clear();
  });

  async function pendingSwitch(blocked: boolean) {
    const labels = new Set<string>();
    const readLifecycle = vi.fn(() => new Promise<never>(() => {}));
    const follow = createPanelWorkspaceFollow({
      windows: {
        panelLabelOf: () => null,
        openLabels: () => [...labels],
        close: async (label) => label === "panel-codex" && labels.delete(label),
        reopen: vi.fn(),
      },
      readLifecycle,
      readTrustedWorkspaces: async () => [],
    });
    const initial = await follow.beginMainSwitch();
    await initial.settle({
      command: "open_workspace",
      path: "/old",
      envelope: {
        ok: true,
        value: { status: "ready", workspace: {}, lifecycle: oldReady },
      },
    });
    labels.add("panel-codex");
    if (blocked) labels.add("panel-chat");
    const mainSwitch = await follow.beginMainSwitch();
    const settle = vi.spyOn(mainSwitch, "settle");
    return { follow, mainSwitch, settle, readLifecycle };
  }

  it.each([false, true])(
    "IPC の settle は一回で、再開の期限でも切替結果を保持する: blocked=%s",
    async (blocked) => {
      vi.useFakeTimers();
      const { follow, mainSwitch, settle, readLifecycle } =
        await pendingSwitch(blocked);
      vi.spyOn(follow, "beginMainSwitch").mockResolvedValue(mainSwitch);
      const command = "open_workspace";
      const path = "/target";
      const value = { ...openResult, workspace: {} };
      const openWorkspace = vi.fn(async () => JSON.stringify(value));
      const agentSettle = vi.fn(async () => {});
      const abort = vi.fn(async () => {});
      vi.spyOn(agentRun, "createAgentRunSwitchCoordinator").mockReturnValue({
        begin: async () => ({
          command,
          before,
          readSnapshot: async () => oldReady,
          settle: agentSettle,
          abort,
        }),
      });
      registerIpcRouter(
        { openWorkspace } as unknown as NapiBackendLike,
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          enabled: true,
          recorder: {
            recordResponse: vi.fn(),
            recordSubagentExecution: vi.fn(),
            resolveRun: vi.fn(),
            updateToolCall: vi.fn(),
          },
        },
        undefined,
        follow,
      );
      const reply = vi.fn();
      void handlers.get(IPC.invoke)!({ sender: {} }, command, { path }).then(
        reply,
      );
      await vi.advanceTimersByTimeAsync(4_999);
      expect(readLifecycle).toHaveBeenCalledOnce();
      expect(reply).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const envelope = blocked
        ? { ok: false, error: PANEL_WINDOWS_STILL_OPEN_MESSAGE }
        : { ok: true, value };
      expect(settle).toHaveBeenCalledExactlyOnceWith({
        command,
        path,
        envelope,
      });
      expect(openWorkspace).toHaveBeenCalledTimes(blocked ? 0 : 1);
      expect(agentSettle).toHaveBeenCalledTimes(blocked ? 0 : 1);
      expect(abort).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledExactlyOnceWith(envelope);
    },
  );

  it("保存拒否でも settle は一回で、期限後に束縛を照合する", async () => {
    vi.useFakeTimers();
    const { mainSwitch, settle, readLifecycle } = await pendingSwitch(false);
    const owner = {};
    const read = vi.fn(async () => oldReady);
    const refuse = await prepareUnsettledSaveRefusal(
      read,
      () => owner,
      () => 1,
    );
    const reply = vi.fn();
    void refuse(mainSwitch, "open_workspace", "/target").then(reply);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(readLifecycle).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
    expect(reply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settle).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(2);
    const code = "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE";
    expect(reply).toHaveBeenCalledExactlyOnceWith({
      ok: false,
      error: code,
      errorInfo: {
        code,
        message: code,
        outcome: "failed",
        retryable: false,
        details: before,
      },
    });
  });
});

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

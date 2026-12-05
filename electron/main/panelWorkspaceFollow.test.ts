import { describe, expect, it, vi } from "vitest";
import {
  createPanelWorkspaceFollow,
  type PanelWindowControl,
} from "./panelWorkspaceFollow.js";
import type { WorkspaceLifecycleView } from "./workspaceLifecycleView.js";

const MAIN = { name: "main" };
const PANEL = { name: "panel-codex" };

function ready(token: string, revision = 1): WorkspaceLifecycleView {
  return {
    schemaVersion: 1,
    revision,
    status: "ready",
    activation: "ready",
    bindingToken: token,
  };
}

function opened(token: string, extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    value: {
      status: "ready",
      workspace: { name: "w", workspaceId: "id-1", isExisting: false },
      lifecycle: ready(token),
      ...extra,
    },
  };
}

function setup(panels: Record<string, boolean> = {}) {
  let view: WorkspaceLifecycleView | null = null;
  const open = new Set(Object.keys(panels));
  const windows: PanelWindowControl = {
    panelLabelOf: (win) => (win === PANEL ? "panel-codex" : null),
    openLabels: () => [...open],
    close: vi.fn(async (label: string) => {
      if (!panels[label]) return false;
      open.delete(label);
      return true;
    }),
    reopen: vi.fn((label: string) => {
      open.add(label);
    }),
  };
  const follow = createPanelWorkspaceFollow({
    windows,
    readLifecycle: async () => view,
  });
  const switchTo = async (
    path: string,
    token: string,
    extra: Record<string, unknown> = {},
  ) => {
    const run = await follow.beginMainSwitch();
    view = ready(token);
    await run.settle({
      command: "open_workspace",
      path,
      envelope: opened(token, extra),
    });
  };
  return {
    follow,
    windows,
    switchTo,
    setView: (next: WorkspaceLifecycleView | null) => {
      view = next;
    },
    ask: (path: string) =>
      follow.answerPanel("open_workspace", { path }, PANEL),
  };
}

describe("panel windows ride the main window's workspace (DR-JF-14)", () => {
  it("leaves the main window's calls to Native", async () => {
    const { follow } = setup();
    await expect(
      follow.answerPanel("open_workspace", { path: "/a" }, MAIN),
    ).resolves.toBeNull();
    await expect(
      follow.answerPanel("restore_backup", {}, null),
    ).resolves.toBeNull();
  });

  it("answers a panel with the main window's open, as an existing workspace without a migration", async () => {
    const t = setup();
    await t.switchTo("/a", "token-a", {
      status: "migrated",
      migration: { fromSchema: 1, toSchema: 2 },
    });
    t.setView(ready("token-a", 7));

    await expect(t.ask("/a")).resolves.toEqual({
      ok: true,
      value: {
        status: "ready",
        workspace: { name: "w", workspaceId: "id-1", isExisting: true },
        lifecycle: ready("token-a", 7),
      },
    });
  });

  it("refuses a panel when nothing, another path or another binding is open", async () => {
    const t = setup();
    await expect(t.ask("/a")).resolves.toMatchObject({ ok: false });
    await t.switchTo("/a", "token-a");
    await expect(t.ask("/b")).resolves.toMatchObject({ ok: false });
    t.setView(ready("token-other"));
    await expect(t.ask("/a")).resolves.toMatchObject({ ok: false });
    t.setView({
      schemaVersion: 1,
      revision: 3,
      status: "transition",
      activation: "none",
      bindingToken: "token-a",
    });
    await expect(t.ask("/a")).resolves.toMatchObject({ ok: false });
  });

  it("does not keep an open without a lifecycle proof", async () => {
    const t = setup();
    const run = await t.follow.beginMainSwitch();
    t.setView(ready("token-a"));
    await run.settle({
      command: "open_workspace",
      path: "/a",
      envelope: { ok: true, value: { status: "ready", workspace: {} } },
    });
    await expect(t.ask("/a")).resolves.toMatchObject({ ok: false });
  });

  it("refuses restore commands from a panel", async () => {
    const { follow } = setup();
    for (const command of ["restore_backup", "restore_recovery_candidate"]) {
      await expect(
        follow.answerPanel(command, {}, PANEL),
      ).resolves.toMatchObject({ ok: false });
    }
  });

  it("makes a panel wait for a switch that is still running", async () => {
    const t = setup();
    const run = await t.follow.beginMainSwitch();
    const answer = t.ask("/b");
    let settled = false;
    void answer.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    t.setView(ready("token-b"));
    await run.settle({
      command: "open_workspace",
      path: "/b",
      envelope: opened("token-b"),
    });
    await expect(answer).resolves.toMatchObject({ ok: true });
  });

  it("closes panels before a switch and reopens only the ones that closed", async () => {
    const t = setup({ "panel-codex": true, "panel-chat": false });
    const run = await t.follow.beginMainSwitch();
    expect(t.windows.close).toHaveBeenCalledTimes(2);
    expect(t.windows.reopen).not.toHaveBeenCalled();

    t.setView(ready("token-b"));
    await run.settle({
      command: "open_workspace",
      path: "/b",
      envelope: opened("token-b"),
    });
    expect(t.windows.reopen).toHaveBeenCalledExactlyOnceWith("panel-codex");
  });

  it("reopens after a failed switch that left the old workspace ready", async () => {
    const t = setup({ "panel-codex": true });
    t.setView(ready("token-a"));
    const run = await t.follow.beginMainSwitch();
    await run.settle({
      command: "open_workspace",
      path: "/b",
      envelope: { ok: false },
    });
    expect(t.windows.reopen).toHaveBeenCalledExactlyOnceWith("panel-codex");
  });

  it("keeps panels closed until the next open when the old binding is gone (restore)", async () => {
    const t = setup({ "panel-codex": true });
    t.setView(ready("token-a"));
    const restore = await t.follow.beginMainSwitch();
    t.setView(ready("token-restored"));
    await restore.settle({
      command: "restore_backup",
      path: undefined,
      envelope: { ok: true, value: { status: "restored" } },
    });
    expect(t.windows.reopen).not.toHaveBeenCalled();

    await t.switchTo("/a", "token-reloaded");
    expect(t.windows.reopen).toHaveBeenCalledExactlyOnceWith("panel-codex");
  });

  it("reopens once, after the last of two overlapping switches", async () => {
    const t = setup({ "panel-codex": true });
    t.setView(ready("token-a"));
    const first = await t.follow.beginMainSwitch();
    const second = await t.follow.beginMainSwitch();

    t.setView(ready("token-b"));
    await first.settle({
      command: "open_workspace",
      path: "/b",
      envelope: opened("token-b"),
    });
    expect(t.windows.reopen).not.toHaveBeenCalled();
    await second.settle({
      command: "open_workspace",
      path: "/c",
      envelope: { ok: true, value: { status: "not-admitted" } },
    });
    expect(t.windows.reopen).toHaveBeenCalledExactlyOnceWith("panel-codex");
  });
});

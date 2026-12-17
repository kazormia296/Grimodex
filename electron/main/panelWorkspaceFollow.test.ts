import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../test-fixtures/deferred.js";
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
      workspace: { name: "w", workspaceId: "id-1", isExisting: true },
      lifecycle: ready(token),
      ...extra,
    },
  };
}

function setup(panels: Record<string, boolean> = {}) {
  let view: WorkspaceLifecycleView | null = null;
  const open = new Set(Object.keys(panels));
  const trusted: string[] = [];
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
  const readLifecycle = vi.fn(
    async (): Promise<WorkspaceLifecycleView | null> => view,
  );
  const readTrustedWorkspaces = vi.fn(async () => trusted);
  const follow = createPanelWorkspaceFollow({
    windows,
    readLifecycle,
    readTrustedWorkspaces,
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
    readLifecycle,
    readTrustedWorkspaces,
    open,
    trusted,
    switchTo,
    setView: (next: WorkspaceLifecycleView | null) => {
      view = next;
    },
    ask: (path: string) =>
      follow.answerPanel("open_workspace", { path }, PANEL),
  };
}

describe("別窓の切替と再開の順序", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("閉鎖の期限後に閉じた窓は再開せず、切替の拒否を保持する", async () => {
    vi.useFakeTimers();
    const t = setup();
    await t.switchTo("/a", "token-a");
    t.open.add("panel-codex");
    t.open.add("panel-chat");
    vi.mocked(t.windows.close).mockImplementation(
      (label, ms) =>
        new Promise((resolve) => {
          setTimeout(() => resolve(false), ms);
          setTimeout(() => t.open.delete(label), ms + 1);
        }),
    );
    const pending = t.follow.beginMainSwitch();
    expect(t.windows.close).toHaveBeenCalledTimes(2);
    expect(t.windows.close).toHaveBeenCalledWith("panel-codex", 10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    const run = await pending;
    expect(run.blocked).toBe(true);
    await run.settle({
      command: "open_workspace",
      path: "/b",
      envelope: { ok: false },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(t.open.size).toBe(0);
    await t.follow.afterSettingsSaved();
    expect(run.blocked).toBe(true);
    expect(t.windows.reopen).not.toHaveBeenCalled();
  });

  it.each(["設定", "束縛"])("期限後の%sの読みを反映しない", async (stage) => {
    vi.useFakeTimers();
    const t = setup({ "panel-codex": true });
    const trust = deferred<string[]>();
    const view = deferred<WorkspaceLifecycleView>();
    t.readTrustedWorkspaces.mockReturnValueOnce(trust.promise);
    t.readLifecycle.mockReturnValueOnce(view.promise);
    const run = await t.follow.beginMainSwitch();
    const settled = vi.fn();
    void run
      .settle({
        command: "open_workspace",
        path: "/new",
        envelope: opened("token-new", { workspace: { isExisting: false } }),
      })
      .then(settled);
    await vi.advanceTimersByTimeAsync(4_000);
    if (stage === "束縛") trust.resolve(["/new"]);
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).not.toHaveBeenCalled();
    expect(t.readLifecycle).toHaveBeenCalledTimes(stage === "束縛" ? 1 : 0);
    await vi.advanceTimersByTimeAsync(1);
    expect.soft(settled).toHaveBeenCalledOnce();
    if (stage === "設定") trust.resolve(["/new"]);
    view.resolve(ready("token-new"));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.readLifecycle).toHaveBeenCalledTimes(stage === "束縛" ? 1 : 0);
    expect(t.windows.reopen).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["token-a", 4_999, 1],
    ["token-other", 4_999, 0],
    ["token-a", 5_000, 0],
  ] as const)(
    "別窓の受付を同期で開始し、再開前に束縛と期限を照合する: %s、%i ms",
    async (binding, ms, count) => {
      vi.useFakeTimers();
      const t = setup({ "panel-codex": true });
      t.setView(ready("token-a"));
      // 同時刻なら期限のタイマーより先に読みを完了させる。
      t.readLifecycle.mockImplementationOnce(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve(ready(binding)), ms),
          ),
      );
      const run = await t.follow.beginMainSwitch();
      const pending = run.settle({
        command: "open_workspace",
        path: "/a",
        envelope: opened("token-a"),
      });
      const answer = t.ask("/a");
      expect(t.readLifecycle).toHaveBeenCalledTimes(2);
      await expect(answer).resolves.toMatchObject({ ok: true });
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(t.windows.reopen).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(t.windows.reopen).toHaveBeenCalledTimes(count);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([0, 4_000])(
    "同じ束縛で次の切替を拒否した時、前の読みと期限を反映しない: %i ms",
    async (elapsed) => {
      vi.useFakeTimers();
      const t = setup({ "panel-codex": true });
      const first = deferred<WorkspaceLifecycleView>();
      const second = deferred<WorkspaceLifecycleView>();
      t.readLifecycle
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      const open = await t.follow.beginMainSwitch();
      const earlier = open.settle({
        command: "open_workspace",
        path: "/a",
        envelope: opened("token-a"),
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const retry = await t.follow.beginMainSwitch();
      const later = retry.settle({
        command: "open_workspace",
        path: "/b",
        envelope: { ok: false },
      });
      await vi.advanceTimersByTimeAsync(elapsed);
      first.resolve(ready("token-a"));
      await earlier;
      await vi.advanceTimersByTimeAsync(0);
      expect(t.windows.reopen).not.toHaveBeenCalled();
      second.resolve(ready("token-a"));
      await later;
      expect(t.windows.reopen).toHaveBeenCalledExactlyOnceWith("panel-codex");
    },
  );

  it("設定保存後は切替の期限によらず束縛を照合する", async () => {
    vi.useFakeTimers();
    const t = setup({ "panel-codex": true });
    await t.switchTo("/new", "token-new", { workspace: { isExisting: false } });
    const trust = deferred<string[]>();
    t.readTrustedWorkspaces.mockReturnValueOnce(trust.promise);
    const settled = vi.fn();
    const pending = t.follow.afterSettingsSaved().then(settled);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(settled).not.toHaveBeenCalled();
    trust.resolve(["/new"]);
    await pending;
    expect(t.windows.reopen).toHaveBeenCalledExactlyOnceWith("panel-codex");
  });
});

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
      workspace: { name: "w", workspaceId: "id-1", isExisting: false },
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

  it("blocks on a panel still open, reopens the panels that closed, and allows a retry", async () => {
    const t = setup({ "panel-codex": true });
    await t.switchTo("/a", "token-a");
    vi.mocked(t.windows.close).mockClear();
    vi.mocked(t.windows.reopen).mockClear();
    t.open.add("panel-chat");
    const run = await t.follow.beginMainSwitch();
    expect(run).toHaveProperty("blocked", true);
    expect(t.windows.close).toHaveBeenCalledWith("panel-chat", 10_000);
    expect(t.windows.reopen).not.toHaveBeenCalled();

    await run.settle({
      command: "open_workspace",
      path: "/b",
      envelope: { ok: false },
    });
    expect(t.windows.reopen).toHaveBeenCalledExactlyOnceWith("panel-codex");
    t.open.delete("panel-chat");
    await expect(t.ask("/a")).resolves.toMatchObject({ ok: true });
    expect(t.windows.reopen).toHaveBeenCalledOnce();

    const retry = await t.follow.beginMainSwitch();
    expect(retry).toHaveProperty("blocked", false);
    t.setView(ready("token-b"));
    await retry.settle({
      command: "open_workspace",
      path: "/b",
      envelope: opened("token-b"),
    });
    await expect(t.ask("/b")).resolves.toMatchObject({ ok: true });
  });

  it("lets a panel reopened during a blocked switch wait and load the previous workspace", async () => {
    const t = setup({ "panel-codex": true });
    await t.switchTo("/a", "token-a");
    t.open.add("panel-chat");
    let giveUp: (closed: boolean) => void = () => {};
    vi.mocked(t.windows.close).mockImplementation((label) => {
      if (label === "panel-chat")
        return new Promise<boolean>((resolve) => {
          giveUp = resolve;
        });
      t.open.delete(label);
      return Promise.resolve(true);
    });
    const pending = t.follow.beginMainSwitch();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // 閉じ終えた label で、利用者が別窓を開き直す。
    t.open.add("panel-codex");
    let answer: unknown;
    const asking = t.ask("/a").then((value) => {
      answer = value;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(answer).toBeUndefined();

    giveUp(false);
    const run = await pending;
    expect(run).toHaveProperty("blocked", true);
    await run.settle({
      command: "open_workspace",
      path: "/b",
      envelope: { ok: false },
    });
    await asking;
    expect(answer).toMatchObject({ ok: true });
  });

  it("ignores a false close result for a panel already gone from the registry", async () => {
    const t = setup({ "panel-codex": false });
    vi.mocked(t.windows.close).mockImplementationOnce(async (label) => {
      t.open.delete(label);
      return false;
    });
    const run = await t.follow.beginMainSwitch();
    expect(run).toHaveProperty("blocked", false);
    await run.settle({
      command: "restore_backup",
      path: undefined,
      envelope: { ok: true },
    });
    expect(t.windows.reopen).not.toHaveBeenCalled();
  });

  it("blocks when a previously closed label is open again and its current close throws", async () => {
    const t = setup({ "panel-codex": true });
    await t.switchTo("/a", "token-a");
    vi.mocked(t.windows.reopen).mockClear();
    const previous = await t.follow.beginMainSwitch();
    t.open.add("panel-codex");
    vi.mocked(t.windows.close).mockRejectedValueOnce(new Error("close failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const current = await t.follow.beginMainSwitch();
      expect(current).toHaveProperty("blocked", true);
      t.open.delete("panel-codex");
      for (const run of [previous, current]) {
        await run.settle({
          command: "restore_backup",
          path: undefined,
          envelope: { ok: false },
        });
      }
      expect(t.windows.reopen).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("reopens after a failed switch that left the old workspace ready", async () => {
    const t = setup({ "panel-codex": true });
    await t.switchTo("/a", "token-a");
    vi.mocked(t.windows.reopen).mockClear();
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

  it("keeps panels closed until the new workspace's trust is saved", async () => {
    const t = setup({ "panel-codex": true });
    const created = {
      workspace: { name: "n", workspaceId: "id-2", isExisting: false },
    };
    await t.switchTo("/new", "token-new", created);
    await t.follow.afterSettingsSaved();
    expect(t.windows.reopen).not.toHaveBeenCalled();

    t.trusted.push("/new");
    await t.follow.afterSettingsSaved();
    await t.follow.afterSettingsSaved();
    expect(t.windows.reopen).toHaveBeenCalledExactlyOnceWith("panel-codex");
  });

  it("reopens at once when the new workspace's path is already trusted", async () => {
    const t = setup({ "panel-codex": true });
    t.trusted.push("/new");
    await t.switchTo("/new", "token-new", {
      workspace: { name: "n", workspaceId: "id-2", isExisting: false },
    });
    expect(t.windows.reopen).toHaveBeenCalledExactlyOnceWith("panel-codex");
  });

  it("does not reopen on a settings save when the binding has moved on", async () => {
    const t = setup({ "panel-codex": true });
    await t.switchTo("/new", "token-new", {
      workspace: { name: "n", workspaceId: "id-2", isExisting: false },
    });
    t.trusted.push("/new");
    t.setView(ready("token-restored"));
    await t.follow.afterSettingsSaved();
    expect(t.windows.reopen).not.toHaveBeenCalled();
  });

  it("does not reopen when the binding moves during the settings read", async () => {
    const t = setup({ "panel-codex": true });
    await t.switchTo("/new", "token-new", {
      workspace: { name: "n", workspaceId: "id-2", isExisting: false },
    });
    t.trusted.push("/new");
    t.readTrustedWorkspaces.mockImplementationOnce(async () => {
      t.setView(ready("token-restored"));
      return t.trusted;
    });

    await t.follow.afterSettingsSaved();
    expect(t.windows.reopen).not.toHaveBeenCalled();
  });

  it("refuses a closing panel at once, so its own close can go on", async () => {
    let release: (closed: boolean) => void = () => {};
    const t = setup({ "panel-codex": true });
    t.setView(ready("token-a"));
    vi.mocked(t.windows.close).mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    );
    const begun = t.follow.beginMainSwitch();

    // The panel's startup open holds the lease its close waits for.
    await expect(t.ask("/a")).resolves.toMatchObject({ ok: false });

    await vi.waitFor(() => expect(t.windows.close).toHaveBeenCalled());
    release(true);
    const run = await begun;
    t.setView(ready("token-b"));
    await run.settle({
      command: "open_workspace",
      path: "/b",
      envelope: opened("token-b"),
    });
    expect(t.windows.reopen).toHaveBeenCalledExactlyOnceWith("panel-codex");
    await expect(t.ask("/b")).resolves.toMatchObject({ ok: true });
  });

  it("lets go of a waiting panel when a later switch asks it to close", async () => {
    const t = setup();
    const first = await t.follow.beginMainSwitch();
    const answer = t.ask("/a");
    await Promise.resolve();
    vi.spyOn(t.windows, "openLabels").mockReturnValueOnce(["panel-codex"]);
    const second = await t.follow.beginMainSwitch();

    await expect(answer).resolves.toMatchObject({ ok: false });
    for (const run of [first, second])
      await run.settle({
        command: "open_workspace",
        path: "/a",
        envelope: { ok: false },
      });
  });

  it("does not reopen when a restore overlaps an open, until the next open", async () => {
    const t = setup({ "panel-codex": true });
    t.setView(ready("token-a"));
    const open = await t.follow.beginMainSwitch();
    const restore = await t.follow.beginMainSwitch();

    t.setView(ready("token-b"));
    await open.settle({
      command: "open_workspace",
      path: "/b",
      envelope: opened("token-b"),
    });
    t.setView(ready("token-restored"));
    await restore.settle({
      command: "restore_backup",
      path: undefined,
      envelope: { ok: true, value: { status: "restored" } },
    });
    expect(t.windows.reopen).not.toHaveBeenCalled();

    await t.switchTo("/b", "token-reloaded");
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

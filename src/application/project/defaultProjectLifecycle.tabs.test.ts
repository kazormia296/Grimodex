// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "@/application/composition/runtimeStoreComposition";
import { db } from "@/db/client";
import { projects, treeNodes } from "@/db/schema";
import { TAB_STATE_KEY } from "@/features/editor/tabPersistence";
import { useTabStore } from "@/features/editor/tabStore";
import {
  LAST_ACTIVE_PROJECT_KEY,
  useProjectStore,
} from "@/features/project/projectStore";
import * as settings from "@/features/settings/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";

const workspaces = new Map<string, PersistentBrowserMock>();
let current: PersistentBrowserMock;
let revision = 0;
let pauseNextRead: (() => Promise<void>) | undefined;

async function invoke(cmd: string, args: Record<string, unknown> = {}) {
  if (cmd === "open_workspace") {
    current = workspaces.get(String(args.path))!;
    revision++;
    return {
      ok: true,
      value: {
        status: "ready",
        workspace: {
          name: args.path,
          workspaceId: args.path,
          isExisting: true,
        },
        lifecycle: {
          schemaVersion: 1,
          revision,
          bindingToken: `fixture-${revision}`,
          status: "ready",
          activation: "ready",
        },
      },
    };
  }
  if (
    cmd === "db_execute" &&
    current === workspaces.get("copy") &&
    pauseNextRead &&
    /^select/i.test(String(args.sql))
  ) {
    const pause = pauseNextRead;
    pauseNextRead = undefined;
    await pause();
  }
  if (cmd === "foreshadow_list_with_labels")
    return { ok: true, value: { foreshadows: [], setups: [] } };
  if (
    cmd === "plot_thread_list" ||
    cmd === "plot_thread_list_links" ||
    cmd === "plot_thread_plan_list"
  )
    return { ok: true, value: [] };
  return { ok: true, value: await current.invoke(cmd, args) };
}

async function open(name: string) {
  const outcome = await useWorkspaceStore.getState().openWorkspace(name);
  expect(outcome, useWorkspaceStore.getState().error ?? name).toBe("opened");
  expect(useTreeStore.getState().projectId).toBe("A");
  expect(useProjectStore.getState().degradedParticipants).toEqual([]);
}

beforeEach(async () => {
  vi.spyOn(console, "debug").mockImplementation(() => {});
  vi.stubGlobal("grimodex", { invoke, listen: () => () => {} });
  const now = new Date().toISOString();
  for (const name of ["original", "copy"]) {
    current = await createBrowserMock({
      allowProtectedWriterTestFixtures: true,
    });
    workspaces.set(name, current);
    for (const id of ["A", "B"]) {
      await db.insert(projects).values({
        id,
        title: id,
        language: "ja",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(treeNodes).values({
        id: `scene-${id}`,
        projectId: id,
        nodeType: "scene",
        title: id,
        sortOrder: "a0",
        createdAt: now,
        updatedAt: now,
      });
    }
    await settings.setSetting(LAST_ACTIVE_PROJECT_KEY, "A");
    if (name === "copy") {
      await settings.setProjectSetting(
        "A",
        TAB_STATE_KEY,
        JSON.stringify({ tabs: [], isLinearMode: false }),
      );
    }
  }
  await open("original");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  pauseNextRead = undefined;
  useTabStore.getState().disposeAutoSave?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const workspace of workspaces.values()) workspace.close();
  workspaces.clear();
});

it("切替先の読込中に旧作業場のタブ保存が発火しても切替先の設定を上書きしない", async () => {
  const save = vi.spyOn(settings, "setProjectSetting");
  useTabStore.getState().openPinned("scene-A");
  useTabStore.getState().toggleLinearMode();
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const reading = new Promise<void>((resolve) => {
    pauseNextRead = () => {
      resolve();
      return paused;
    };
  });
  const opening = open("copy");
  try {
    await Promise.race([reading, opening]);
    expect(pauseNextRead).toBeUndefined();
    await vi.advanceTimersByTimeAsync(501);
  } finally {
    resume();
    await opening;
  }
  const saved = await settings.getProjectSetting("A", TAB_STATE_KEY);
  expect(JSON.parse(saved!)).toMatchObject({ tabs: [], isLinearMode: false });
  expect(save).toHaveBeenCalledExactlyOnceWith(
    "A",
    TAB_STATE_KEY,
    expect.any(String),
  );
});

it.each([0, 501])(
  "固定から%dms後に作品を切り替え、Aに戻ると固定したタブが復元される",
  async (elapsed) => {
    const save = vi.spyOn(settings, "setProjectSetting");
    useTabStore.getState().openPinned("scene-A");
    await vi.advanceTimersByTimeAsync(elapsed);
    await useProjectStore.getState().loadProject("B");
    expect(useTreeStore.getState().projectId).toBe("B");
    await vi.advanceTimersByTimeAsync(501);
    await useProjectStore.getState().loadProject("A");
    expect(useTreeStore.getState().projectId).toBe("A");
    expect(useTabStore.getState().tabs).toMatchObject([
      { nodeId: "scene-A", isPreview: false },
    ]);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      "A",
      TAB_STATE_KEY,
      expect.any(String),
    );
  },
);

it.each(["作品", "作業場"])(
  "配置の保存に失敗しても%sの切替を完了し、切替先へ再送しない",
  async (target) => {
    const save = vi
      .spyOn(settings, "setProjectSetting")
      .mockRejectedValueOnce(new Error("tab save failed"));
    useTabStore.getState().openPinned("scene-A");
    if (target === "作品") {
      await useProjectStore.getState().loadProject("B");
      expect(useTreeStore.getState().projectId).toBe("B");
    } else {
      await open("copy");
    }
    await vi.advanceTimersByTimeAsync(501);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      "A",
      TAB_STATE_KEY,
      expect.any(String),
    );
    expect(useTabStore.getState().tabs).toEqual([]);
  },
);

// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  dispatchInvoke,
  type NapiBackendLike,
} from "@/../electron/shared/ipcContract";
import "@/application/composition/runtimeStoreComposition";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";
import { db } from "@/db/client";
import { projects, treeNodes } from "@/db/schema";
import {
  useProjectStore,
  LAST_ACTIVE_PROJECT_KEY,
} from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useTreeStore } from "@/features/tree/treeStore";
import { setSetting } from "@/features/settings/api";
import { useTabStore } from "@/features/editor/tabStore";
import { useKouetsuStore } from "@/features/kouetsu/kouetsuStore";
import { useFullCheckStore } from "@/features/kouetsu/fullCheck";
import { RunControl } from "@/features/kouetsu/triage/RunControl";
import { useAiSettingsStore, DEFAULT_AI_SETTINGS } from "@/features/chat/store";
import { applyAiPolicyChange } from "@/features/ai-policy/policyChange";
import { eq } from "drizzle-orm";
import i18next from "@/lib/i18n";

vi.mock("@/features/post-effect/desktopNotify", () => ({
  ensureNotificationPermission: async () => {},
  notifyRunTerminalIfUnfocused: async () => {},
}));

const scope = { type: "project" } as const;
const memory = new Map<string, PersistentBrowserMock>();
let current: PersistentBrowserMock;
const starts: Array<{ effect: string; project: string; text: string }> = [];
const listeners = new Map<string, Set<(payload: unknown) => void>>();
let revision = 0;

async function invoke(cmd: string, args: Record<string, unknown> = {}) {
  if (cmd === "open_workspace") {
    current = memory.get(String(args.path))!;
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
  if (cmd === "start_post_effect_run_multi") {
    return dispatchInvoke(cmd, args, {
      shell: {},
      secrets: {
        getApiKeyForRequest: () => null,
        resolveApiKeyForRequest: () => "",
      },
      backend: {
        getAiSettings: async () => "{}",
        startPostEffectRunMulti: async (req: {
          effect_type: string;
          project_id: string;
          scenes: { scene_text: string }[];
        }) => {
          starts.push({
            effect: req.effect_type,
            project: req.project_id,
            text: req.scenes[0].scene_text.trim(),
          });
          const run_id = `run-${starts.length}`;
          if (starts.length > 1)
            queueMicrotask(() => {
              for (const cb of listeners.get("post_effect:done") ?? [])
                cb({ run_id, annotation_count: 0 });
            });
          return JSON.stringify({ run_id, from_cache: false });
        },
      } as unknown as NapiBackendLike,
    });
  }
  if (cmd.startsWith("start_post_effect"))
    throw new Error("Unexpected AI request");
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

function listen(channel: string, cb: (payload: unknown) => void) {
  if (!listeners.has(channel)) listeners.set(channel, new Set());
  const set = listeners.get(channel)!;
  set.add(cb);
  return () => set.delete(cb);
}

async function open(name: string) {
  const outcome = await useWorkspaceStore.getState().openWorkspace(name);
  expect(outcome, useWorkspaceStore.getState().error ?? name).toBe("opened");
  expect(useTreeStore.getState().projectId).toBe("A");
  expect(useProjectStore.getState().degradedParticipants).toEqual([]);
}

beforeEach(async () => {
  vi.spyOn(console, "debug").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("network disabled");
    }),
  );
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: { invoke, listen },
  });
  useKouetsuStore.getState().setScope(scope);
  const now = new Date().toISOString();
  current = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  memory.set("original", current);
  for (const id of ["A", "B"]) {
    await db.insert(projects).values({
      id,
      title: id,
      language: "ja",
      createdAt: now,
      updatedAt: now,
    });
    const text = id === "B" ? "B_ONLY" : "X…Z";
    await db.insert(treeNodes).values({
      id: `scene-${id}`,
      projectId: id,
      nodeType: "scene",
      title: id,
      sortOrder: "a0",
      content: JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text }] }],
      }),
      createdAt: now,
      updatedAt: now,
    });
  }
  await setSetting(LAST_ACTIVE_PROJECT_KEY, "A");
  await open("original");
});

afterEach(() => {
  cleanup();
  useTabStore.getState().disposeAutoSave?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, "grimodex");
  listeners.clear();
  starts.length = 0;
  for (const m of memory.values()) m.close();
  memory.clear();
});

it.each([true, false])(
  "Aで開始した全体チェックの次の工程にBの原稿を渡さない（Bの分析許可=%s）",
  async (analysis) => {
    const aiPolicy = applyAiPolicyChange(null, { analysis });
    await db.update(projects).set({ aiPolicy }).where(eq(projects.id, "B"));
    await useProjectStore.getState().refreshProjects();
    expect(
      useProjectStore.getState().projects.find((p) => p.id === "B")?.aiPolicy,
    ).toBe(aiPolicy);
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openai",
        model: "fixture-model",
      },
      hasApiKey: true,
    });
    useFullCheckStore.getState().closePipeline();
    useKouetsuStore.setState({
      fullCheckEffects: {
        lint: false,
        typo: true,
        consistency: false,
        review: true,
        meta: false,
        timeline: false,
        intent: false,
      },
    });
    const ui = render(<RunControl />);
    fireEvent.click(
      ui.getByRole("button", { name: i18next.t("kouetsu.fullCheck.run") }),
    );
    ui.unmount();
    await vi.waitFor(() =>
      expect(starts).toEqual([
        { effect: "typo_detection", project: "A", text: "X…Z" },
      ]),
    );
    await useProjectStore.getState().loadProject("B");
    expect(useTreeStore.getState().projectId).toBe("B");
    for (const cb of listeners.get("post_effect:done")!)
      cb({ run_id: "run-1", annotation_count: 0 });
    await vi.waitFor(() =>
      expect(useFullCheckStore.getState().running).toBe(false),
    );
    expect(useFullCheckStore.getState().failures).toEqual([]);
    // 起動が作品 A・本文 X…Z の 1 件のままであること（B への起動が 1 件も無いことだけでは見逃すため）。
    expect(starts).toEqual([
      { effect: "typo_detection", project: "A", text: "X…Z" },
    ]);
  },
);

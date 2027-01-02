import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

type Handler = (
  event: unknown,
  command: string,
  args: unknown,
) => Promise<Envelope>;
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  appData: "",
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => mocks.appData,
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: Handler) =>
      mocks.handlers.set(channel, handler),
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));
vi.mock("@/features/layout/multiwindow/panelWindow", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  isPanelWindow: () => false,
  getPanelWindowHandle: async () => null,
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "consistency-test",
  recordChangeEvent: vi.fn(),
  acquireTimelapseReplacementFence: () => ({
    commit: vi.fn(),
    release: vi.fn(),
  }),
  flushStrict: vi.fn(async () => {}),
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleCodexIndex: vi.fn(),
  scheduleSceneIndex: vi.fn(),
}));
vi.mock("@/features/codex/mentionRescanQueue", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  enqueueRescan: vi.fn(async () => {}),
}));

// DOM を使うモジュールは renderer 側で型検査する。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderer(specifier: string): Promise<Record<string, any>> {
  return import(/* @vite-ignore */ specifier);
}

const projectId = "default-project";
const model = "fixture-local-model";
const folderId = "chapter";
const firstEntryId = "character";
let root: string | undefined;
let workspacePath: string;
let backend: NapiBackendLike | undefined;
let route: (
  command: string,
  args?: Record<string, unknown>,
) => Promise<Envelope>;
let calls = 0;
const server = createServer((req, res) => {
  req.resume();
  calls++;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [
        {
          message: { content: JSON.stringify({ violations: [] }) },
          finish_reason: "stop",
        },
      ],
    }),
  );
});

async function invoke<T>(command: string, args?: Record<string, unknown>) {
  const result = await route(command, args);
  if (!result.ok) throw new Error(result.error);
  return result.value as T;
}

beforeAll(async () => {
  const addon = path.resolve(
    __dirname,
    "../native/grimodex-node/grimodex-node.node",
  );
  const { Backend } = createRequire(import.meta.url)(addon) as {
    Backend: new (appData: string) => NapiBackendLike;
  };
  root = realpathSync(mkdtempSync(path.join(process.cwd(), ".consistency-")));
  mocks.appData = path.join(root, "app-data");
  mkdirSync(mocks.appData);
  backend = new Backend(mocks.appData);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { IPC } = await import("../shared/ipcContract.js");
  const gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  registerIpcRouter(
    backend,
    {},
    { resolveApiKeyForRequest: () => "", getApiKeyForRequest: () => null },
    undefined,
    undefined,
    gate,
  );
  const handler = mocks.handlers.get(IPC.invoke);
  if (!handler) throw new Error("invoke が未登録です");
  const event = {
    sender: { id: 7, isDestroyed: () => false, once: () => undefined },
  };
  route = (command, args = {}) => handler(event, command, args);
  workspacePath = path.join(root, "workspace");
  await invoke("open_workspace", { path: workspacePath });
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { grimodex: { invoke: route } }),
  );
  const { default: i18next } = await import("i18next");
  await i18next.init({ lng: "ja", fallbackLng: false, resources: {} });
  const { setCurrentWorkspaceIdentity } = await renderer(
    "@/runtime/workspaceIdentity",
  );
  const { setCurrentRuntimeProjectId } = await renderer(
    "@/runtime/projectIdentity",
  );
  const { publishCurrentProjectId } = await renderer(
    "@/application/project/currentProjectAuthority",
  );
  const { useProjectStore } = await renderer("@/features/project/projectStore");
  setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
  publishCurrentProjectId(projectId);
  setCurrentRuntimeProjectId(projectId);
  useProjectStore.setState({ currentProjectId: projectId });

  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal: AbortSignal.timeout(5000) });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("ポート未確定");
  const settings = await invoke<Record<string, unknown>>("get_ai_settings");
  await invoke("save_ai_settings", {
    settings: {
      ...settings,
      provider: "openai-compatible",
      model,
      toolProtocolMode: "native",
      openaiCompatibleEndpoints: [
        {
          id: "local-1",
          label: "local",
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          customMaxContext: 16_384,
          customMaxOutput: 1024,
        },
      ],
      activeOpenaiCompatibleEndpointId: "local-1",
    },
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (server.listening) {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  if (backend) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

async function runChapter(
  name: string,
  chapter = folderId,
  entryId = firstEntryId,
) {
  const { buildMultiPayload, CONSISTENCY_PROMPT_VERSION } = await renderer(
    "@/features/post-effect/consistencyPayloadBuilder",
  );
  const { loadPostEffectPrompts } = await renderer("@/prompts/index");
  const { scenes, inputHash } = await buildMultiPayload(
    projectId,
    "folder",
    chapter,
    model,
    "consistency",
  );
  expect(scenes).toHaveLength(2);
  for (const scene of scenes) {
    expect(scene.scene_text.trim()).not.toBe("");
    expect(JSON.parse(scene.codex_payload_json)).toContainEqual(
      expect.objectContaining({ id: entryId, name }),
    );
  }
  const started = await invoke<{ run_id: string; from_cache: boolean }>(
    "start_post_effect_run_multi",
    {
      expectedWorkspacePath: workspacePath,
      args: {
        project_id: projectId,
        effect_type: "consistency",
        scope_type: "folder",
        scope_target_id: chapter,
        model,
        model_override: null,
        provider_override: null,
        api_variant_override: null,
        endpoint_id_override: null,
        prompt_version: CONSISTENCY_PROMPT_VERSION,
        input_hash: inputHash,
        scenes,
        system_prompt: (await loadPostEffectPrompts("ja")).consistencySystem,
      },
    },
  );
  const deadline = Date.now() + 20_000;
  for (;;) {
    const runs = await invoke<Array<{ id: string; status: string }>>(
      "list_post_effect_runs",
      { projectId },
    );
    const run = runs.find(({ id }) => id === started.run_id);
    if (run?.status !== "running" || Date.now() >= deadline) {
      expect(run?.status).toBe("completed");
      return { ...started, scenes };
    }
    await delay(50);
  }
}

async function createChapter(folderId: string, entryId: string, name: string) {
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  const { createNode } = await renderer("@/features/tree/api");
  const { usePhaseStore } = await renderer("@/features/codex/phaseStore");
  const { createCodexEntry } = await renderer("@/features/codex/api");
  await useTreeStore.getState().loadTree(projectId, 1);
  await createNode({
    id: folderId,
    projectId,
    nodeType: "folder",
    title: "章",
    sortOrder: "a0",
  });
  for (const id of ["a1", "a2"]) {
    const text = `場面 ${id}`;
    await createNode({
      id: `${folderId}-${id}`,
      projectId,
      parentId: folderId,
      nodeType: "scene",
      title: text,
      sortOrder: id,
      content: JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text }] }],
      }),
    });
  }
  await useTreeStore.getState().reloadTreeOrThrow(projectId, 1);
  usePhaseStore.getState().recomputeSceneOrder(useTreeStore.getState().nodes);
  return createCodexEntry(
    {
      id: entryId,
      projectId,
      type: "character",
      name,
      contextMode: "always",
    },
    { suppressImeExport: true },
  );
}

it("章の校閲では Codex の改名後に全場面を調べ、同じ入力なら完了した結果を使う", async () => {
  const { updateCodexEntry } = await renderer("@/features/codex/api");
  const entry = await createChapter(folderId, firstEntryId, "Alice");
  const initial = await runChapter("Alice");
  expect(initial.from_cache).toBe(false);
  expect(calls).toBe(2);

  await updateCodexEntry(
    projectId,
    firstEntryId,
    { name: "Bob" },
    { baseVersion: entry.version, suppressImeExport: true },
  );
  const renamed = await runChapter("Bob");
  expect(renamed.from_cache).toBe(false);
  expect(renamed.run_id).not.toBe(initial.run_id);
  expect(calls).toBe(4);

  const unchanged = await runChapter("Bob");
  expect(unchanged.from_cache).toBe(true);
  expect(unchanged.run_id).toBe(renamed.run_id);
  expect(calls).toBe(4);
});

it("詳細欄を含めない設定で章を再実行すると項目だけを使って調べる", async () => {
  const { createDefinition, updateDefinition, upsertValue } = await renderer(
    "@/features/codex/detailApi",
  );
  const chapter = "detail-chapter";
  const character = "detail-character";
  await createChapter(chapter, character, "Carol");
  const field = await createDefinition({
    id: "color",
    projectId,
    typeSlug: "character",
    name: "色",
    includeInContext: 1,
  });
  await upsertValue(character, field.id, "青");
  const check = async (detail_values: { name: string; value: string }[]) => {
    const run = await runChapter("Carol", chapter, character);
    expect(run.from_cache).toBe(false);
    for (const scene of run.scenes) {
      expect(JSON.parse(scene.codex_payload_json)).toContainEqual(
        expect.objectContaining({ id: character, detail_values }),
      );
    }
  };
  await check([{ name: "色", value: "青" }]);
  await updateDefinition(
    field.id,
    { includeInContext: 0 },
    { baseVersion: field.version },
  );
  await check([]);
});

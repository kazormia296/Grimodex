import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";
import type { codexEntries } from "../shared/readDomain/db/schema.js";
import { decideCodexAiVisibility } from "../shared/readDomain/features/codex/context/codexAiVisibility.js";
import { buildSceneTimeIndex } from "../shared/readDomain/features/codex/context/sceneTimeIndex.js";

type Handler = (
  event: unknown,
  command: string,
  args: unknown,
) => Promise<Envelope>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: tmpdir,
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: Handler) =>
      handlers.set(channel, handler),
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: vi.fn(),
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "codex-copy-test",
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

// Electron の型検査には renderer のプロジェクトを含めない。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderer(specifier: string): Promise<Record<string, any>> {
  return import(/* @vite-ignore */ specifier);
}

const projectId = "default-project";
const creates: unknown[] = [];
let failPhaseRead = false;
let root: string;
let backend: NapiBackendLike;
let sceneTimeIndex: ReturnType<typeof buildSceneTimeIndex>;

async function activateProject(id: string) {
  const { publishCurrentProjectId } = await renderer(
    "@/application/project/currentProjectAuthority",
  );
  const { setCurrentRuntimeProjectId } = await renderer(
    "@/runtime/projectIdentity",
  );
  const { useProjectStore } = await renderer("@/features/project/projectStore");
  publishCurrentProjectId(id);
  setCurrentRuntimeProjectId(id);
  useProjectStore.setState({ currentProjectId: id });
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "grimodex-codex-copy-"));
  const { Backend } = createRequire(import.meta.url)(
    "../native/grimodex-node/grimodex-node.node",
  ) as {
    Backend: new (appData: string) => NapiBackendLike;
  };
  backend = new Backend(join(root, "app-data"));
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { IPC } = await import("../shared/ipcContract.js");
  const gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  registerIpcRouter(
    backend,
    {} as never,
    undefined,
    undefined,
    { active: false } as never,
    gate,
  );
  const handler = handlers.get(IPC.invoke)!;
  const event = { sender: { id: 7, isDestroyed: () => false, once: vi.fn() } };
  function invoke(command: string, args: Record<string, unknown> = {}) {
    if (command === "codex_create") creates.push(args.payload);
    if (
      failPhaseRead &&
      command === "db_execute" &&
      String(args.sql).includes("codex_entry_phases")
    ) {
      return Promise.resolve({ ok: false, error: "phase read" });
    }
    return handler(event, command, args);
  }
  const path = join(root, "workspace");
  const opened = await invoke("open_workspace", { path });
  if (!opened.ok) throw new Error(opened.error);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { grimodex: { invoke } }),
  );
  const { default: i18next } = await import("i18next");
  await i18next.init({ lng: "ja", fallbackLng: false, resources: {} });
  const { setCurrentWorkspaceIdentity } = await renderer(
    "@/runtime/workspaceIdentity",
  );
  setCurrentWorkspaceIdentity({ path, openRevision: 1 });
  await activateProject(projectId);
  const { createNode, listNodes } = await renderer("@/features/tree/api");
  for (const [index, id] of ["before", "anchor", "after"].entries()) {
    await createNode({
      id,
      projectId,
      title: id,
      nodeType: "scene",
      sortOrder: `a${index}`,
    });
  }
  sceneTimeIndex = buildSceneTimeIndex(await listNodes(projectId));
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (backend)
    expect(JSON.parse(await backend.shutdownWorkspaceLifecycle!()).status).toBe(
      "closed",
    );
  if (root) rmSync(root, { recursive: true, force: true });
});

type Entry = typeof codexEntries.$inferSelect;
async function sourceEntry(
  type: string,
  contextMode: string,
  override: string | null,
  childrenBudget: string,
): Promise<Entry> {
  const { createCodexEntry } = await renderer("@/features/codex/api");
  const { createPhase } = await renderer("@/features/codex/phaseApi");
  const entry = await createCodexEntry({
    id: crypto.randomUUID(),
    projectId,
    type,
    name: `${type}-${contextMode}-${override}`,
    contextMode,
    childrenBudget,
  });
  if (override) {
    await createPhase({
      id: crypto.randomUUID(),
      entryId: entry.id,
      label: override,
      anchorNodeId: "anchor",
      contextModeOverride: override,
    });
  }
  return entry;
}

it.each([
  ["hidden", null, "none", "hidden"],
  ["suppress", null, "compact", "suppress"],
  ["always", null, "generous", "mentioned"],
  ["mentioned", null, "compact", "mentioned"],
  ["mentioned", "suppress", "none", "suppress"],
  ["mentioned", "hidden", "compact", "mentioned"],
  ["hidden", "mentioned", "generous", "hidden"],
  ["always", "mentioned", "generous", "mentioned"],
] as const)(
  "複製とやり直しの設定: %s / %s / %s",
  async (base, override, budget, mode) => {
    const { buildDuplicateCodexEntry } = await renderer(
      "@/features/codex/buildDuplicateCodexEntry",
    );
    const { useCodexStore } = await renderer("@/features/codex/codexStore");
    const { useGlobalHistoryStore } = await renderer(
      "@/store/globalHistoryStore",
    );
    const { getCodexEntry } = await renderer("@/features/codex/api");
    const { listPhasesByEntry } = await renderer("@/features/codex/phaseApi");
    const source = await sourceEntry("character", base, override, budget);
    const data = await buildDuplicateCodexEntry(projectId, source.id);
    const expected = {
      contextMode: mode,
      childrenBudget: budget === "none" ? "none" : "compact",
    };
    creates.length = 0;
    const { id } = await useCodexStore.getState().create(data);
    expect(creates).toEqual([
      expect.objectContaining({
        entryId: id,
        contextMode: mode === "mentioned" ? null : mode,
        childrenBudget: budget === "none" ? "none" : null,
      }),
    ]);
    const copy: Entry = await getCodexEntry(projectId, id);
    expect(copy).toMatchObject(expected);
    expect(await listPhasesByEntry(id)).toEqual([]);
    if (override) {
      const phases = await listPhasesByEntry(source.id);
      const order = ["hidden", "suppress", "mentioned", "always"];
      for (const sceneId of ["before", "after"]) {
        const { texts, hidden } = decideCodexAiVisibility({
          entries: [source, copy],
          phases,
          sceneId,
          sceneTimeIndex,
          resolutionMode: { kind: "resolved", mode: "reading" },
        });
        const resolved = (key: string) =>
          hidden.has(key) ? "hidden" : texts.get(key)!.mode;
        expect(resolved(source.id)).toBe(
          sceneId === "before" || override === "hidden" ? base : override,
        );
        expect(resolved(id)).toBe(mode);
        expect(order.indexOf(resolved(id))).toBeLessThanOrEqual(
          order.indexOf(resolved(source.id)),
        );
      }
    }
    await useGlobalHistoryStore.getState().undo();
    expect(await getCodexEntry(projectId, id)).toBeUndefined();
    await useGlobalHistoryStore.getState().redo();
    expect(creates[1]).toMatchObject({ entryId: id, ...expected });
    expect(await getCodexEntry(projectId, id)).toMatchObject(expected);
  },
);

it("別作品の選択した種別に段階をまとめた設定で項目を作る", async () => {
  const { createProject } = await renderer("@/features/project/api");
  const { seedCodexTypesFromProject } = await renderer(
    "@/features/project/seedCodexTypes",
  );
  const { listCodexEntries } = await renderer("@/features/codex/api");
  const { listPhasesByEntry } = await renderer("@/features/codex/phaseApi");
  const hidden = await sourceEntry("location", "hidden", null, "none");
  const suppressed = await sourceEntry(
    "location",
    "always",
    "suppress",
    "generous",
  );
  const always = await sourceEntry("location", "always", null, "standard");
  // 段階の hidden は数えないので、基本の always のまま写る。
  const hiddenStage = await sourceEntry(
    "location",
    "always",
    "hidden",
    "standard",
  );
  // 段階の mentioned は、基本の always を mentioned に上げて写る。
  const mentionedStage = await sourceEntry(
    "location",
    "always",
    "mentioned",
    "standard",
  );
  const target = "copy-target";
  await createProject({ id: target, title: target });
  await activateProject(target);
  const seed = () => seedCodexTypesFromProject(projectId, target, ["location"]);
  creates.length = 0;
  try {
    failPhaseRead = true;
    await expect(seed()).rejects.toThrow();
    expect(creates).toEqual([]);
    failPhaseRead = false;
    await seed();
    const rows: Entry[] = await listCodexEntries(target);
    expect(rows).toHaveLength(5);
    expect(creates).toHaveLength(5);
    for (const [entry, contextMode] of [
      [hidden, "hidden"],
      [suppressed, "suppress"],
      [always, "always"],
      [hiddenStage, "always"],
      [mentionedStage, "mentioned"],
    ] as const) {
      const expected = {
        name: entry.name,
        contextMode,
        childrenBudget: entry.childrenBudget,
      };
      expect(creates).toContainEqual(expect.objectContaining(expected));
      const row = rows.find(({ name }) => name === entry.name)!;
      expect(row).toMatchObject(expected);
      expect(await listPhasesByEntry(row.id)).toEqual([]);
    }
  } finally {
    failPhaseRead = false;
    await activateProject(projectId);
  }
});

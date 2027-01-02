// @vitest-environment happy-dom
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { IPC } from "../shared/ipcContract.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";
import type {
  CommandArgs,
  Envelope,
  NapiBackendLike,
} from "../shared/ipcContract.js";
import type {
  MapAiBranch,
  MapEdge,
  MapFrame,
  MapNodePosition,
  MapSticky,
} from "../shared/readDomain/db/schema.js";

const handlers = vi.hoisted(
  () => new Map<string, (...args: unknown[]) => Promise<Envelope>>(),
);
vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => os.tmpdir(),
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  ipcMain: {
    handle: (
      channel: string,
      handler: (...args: unknown[]) => Promise<Envelope>,
    ) => handlers.set(channel, handler),
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "map-bulk-delete-undo",
  recordChangeEvent: vi.fn(),
}));
// AI の生成はこの試験で使わない。実体は chat の transport を通して workspace package の
// build 済み出力を要し、package を build しない native の job で読めないので差し替える。
vi.mock("@/features/map/mapAiApi", () => ({
  AiBranchEmptyResponseError: class extends Error {},
  AiBranchStoppedError: class extends Error {},
  blockIfAiBranchStopped: () => false,
  generateAiBranchCards: vi.fn(),
}));

// React とその周辺は型の上で読み込まない。Electron の型検査に React の型が入ると、
// 別の spec が参照する renderer の型が崩れる。実体は Vitest が解決する。
interface FlowElement {
  id: string;
  selected?: boolean;
  data?: Record<string, unknown>;
}
interface FlowProps {
  nodes?: FlowElement[];
  edges?: FlowElement[];
  onConnect?(connection: {
    source: string;
    target: string;
    sourceHandle: null;
    targetHandle: null;
  }): void;
}
interface TestingLibrary {
  act(run: () => unknown): Promise<void>;
  cleanup(): void;
  fireEvent: { keyDown(target: unknown, init: { key: string }): void };
  render(element: unknown): { getByTestId(id: string): unknown };
  waitFor<T>(check: () => T | Promise<T>): Promise<T>;
}
const { createElement } = await renderer<{
  createElement(
    type: unknown,
    props?: object | null,
    ...children: unknown[]
  ): unknown;
}>("react");
const { act, cleanup, fireEvent, render, waitFor } =
  await renderer<TestingLibrary>("@testing-library/react");
const { toast } = await renderer<{
  toast: { warning(message: string): string | number };
}>("sonner");

// Drive selection and animation completion explicitly, leaving MapCanvas and its handlers real.
let flow: FlowProps;
const selected = new Set<string>();
vi.mock("@xyflow/react", async (original) => {
  const real = await original<{ useReactFlow(): object }>();
  return {
    ...real,
    ReactFlow: (props: FlowProps) => {
      flow = props;
      return createElement("div", { "data-testid": "map-flow" });
    },
    useReactFlow: () => ({
      ...real.useReactFlow(),
      getNodes: () =>
        flow.nodes!.map((node) => ({
          ...node,
          selected: selected.has(node.id),
        })),
      getEdges: () =>
        flow.edges!.map((edge) => ({
          ...edge,
          selected: selected.has(edge.id),
        })),
    }),
  };
});

const addon = path.resolve(
  __dirname,
  "../native/grimodex-node/grimodex-node.node",
);
const { Backend } = createRequire(import.meta.url)(addon) as {
  Backend: new (appData: string) => NapiBackendLike;
};

type Location = Pick<MapNodePosition, "boardId" | "x" | "y">;
interface MapApi {
  createBoard(projectId: string, title: string): Promise<{ id: string }>;
  deleteBoard(id: string): Promise<Pick<HistoryEntry, "undo" | "redo">>;
  createSticky(
    input: Location & { title: string; body: string },
  ): Promise<{ sticky: MapSticky; position: MapNodePosition }>;
  getSticky(id: string): Promise<MapSticky | undefined>;
  updateSticky(
    id: string,
    patch: { body?: string; colorSlot?: number },
  ): Promise<MapSticky>;
  promoteSticky(
    stickyId: string,
    positionId: string,
    targetType: "note",
    options: { projectId: string },
  ): Promise<{ newEntityId: string; updatedPosition: MapNodePosition }>;
  adoptSticky(stickyId: string): Promise<{ sticky: MapSticky }>;
  upsertNodePosition(
    input: Location & { nodeRefType: "scene"; treeNodeId: string },
  ): Promise<MapNodePosition>;
  listNodePositions(boardId: string): Promise<MapNodePosition[]>;
  createFrame(
    input: Location & { width: number; height: number },
  ): Promise<MapFrame>;
  listFrames(boardId: string): Promise<MapFrame[]>;
  createAiBranch(
    boardId: string,
    prompt: string,
    seeds: string[],
    cards: { title: string; body: string }[],
  ): Promise<{ branch: MapAiBranch; positions: MapNodePosition[] }>;
  listAiBranches(boardId: string): Promise<MapAiBranch[]>;
  createUserEdge(
    input: Pick<
      MapEdge,
      | "boardId"
      | "fromPositionId"
      | "toPositionId"
      | "forwardLabel"
      | "backwardLabel"
    >,
  ): Promise<MapEdge>;
  listUserEdges(boardId: string): Promise<MapEdge[]>;
}
type HistoryEntry = {
  kind: "map";
  label: string;
  undo(): Promise<void>;
  redo(): Promise<void>;
};
type History = {
  past: HistoryEntry[];
  future: HistoryEntry[];
  push(entry: HistoryEntry): void;
  undo(): Promise<void>;
  redo(): Promise<void>;
  clear(): void;
};

let backend: NapiBackendLike;
let workspacePath: string;
let projectId: string;
let sceneId: string;
let api: MapApi;
let MapCanvas: unknown;
let history: () => History;
let setBoard: (id: string) => void;
let resetTrash: (id: string | null) => void;
let delayBranchDelete: (() => Promise<void>) | undefined;

// Resolve renderer aliases via Vitest, outside the Electron TypeScript project.
async function renderer<T>(specifier: string): Promise<T> {
  return import(specifier);
}

function route(command: string, args: CommandArgs = {}) {
  return handlers.get(IPC.invoke)!(
    { sender: { id: 7, isDestroyed: () => false, once: () => undefined } },
    command,
    args,
  );
}

function ok<T>(reply: Envelope): T {
  if (!reply.ok) throw new Error(reply.error);
  return reply.value as T;
}

async function rows<T>(sql: string, ...params: string[]) {
  return ok<{ rows: T[] }>(
    await route("db_execute", { sql, params, method: "all" }),
  ).rows;
}

beforeAll(async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-map-bulk-delete-"));
  backend = new Backend(path.join(root, "app-data"));
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { activateThroughMain } =
    await import("./profileActivation.test.support.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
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
  const seeded = ok<{ path: string; projectId: string }>(
    await route("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  );
  workspacePath = seeded.path;
  projectId = seeded.projectId;
  ok(await route("open_workspace", { path: seeded.path }));
  expect(await activateThroughMain(backend, gate)).toEqual({
    status: "activated",
  });
  vi.stubGlobal("grimodex", {
    listen: vi.fn(async () => () => {}),
    async invoke(command: string, args: CommandArgs = {}) {
      if (
        command === "map_write_bundle" &&
        (args.payload as { kind: string }).kind === "erase-ai-branch"
      ) {
        await delayBranchDelete?.();
      }
      return route(command, args);
    },
  });
  const [scene] = await rows<{ id: string }>(
    "SELECT id FROM tree_nodes WHERE project_id = ? AND node_type = 'scene' ORDER BY id LIMIT 1",
    projectId,
  );
  sceneId = scene.id;
  const { setCurrentWorkspaceIdentity } = await renderer<{
    setCurrentWorkspaceIdentity(identity: {
      path: string;
      openRevision: number;
    }): void;
  }>("@/runtime/workspaceIdentity");
  setCurrentWorkspaceIdentity({ path: seeded.path, openRevision: 1 });
  const { useProjectStore } = await renderer<{
    useProjectStore: { setState(state: { currentProjectId: string }): void };
  }>("@/features/project/projectStore");
  useProjectStore.setState({ currentProjectId: projectId });
  const { useTreeStore } = await renderer<{
    useTreeStore: {
      getState(): { reloadTreeOrThrow(id: string): Promise<void> };
    };
  }>("@/features/tree/treeStore");
  await useTreeStore.getState().reloadTreeOrThrow(projectId);
  api = await renderer<MapApi>("@/features/map/mapApi");
  ({ MapCanvas } = await renderer<{ MapCanvas: unknown }>(
    "@/features/map/MapCanvas",
  ));
  const { useGlobalHistoryStore } = await renderer<{
    useGlobalHistoryStore: { getState(): History };
  }>("@/store/globalHistoryStore");
  history = useGlobalHistoryStore.getState;
  const { useMapStore } = await renderer<{
    useMapStore: { getState(): { setActiveBoardId(id: string): void } };
  }>("@/features/map/mapStore");
  setBoard = useMapStore.getState().setActiveBoardId;
  const trash = await renderer<{
    useTrashBinStore: {
      getState(): { resetForProject(id: string | null): void };
    };
  }>("@/features/trash-bin/trashBinStore");
  resetTrash = trash.useTrashBinStore.getState().resetForProject;
});

afterEach(() => {
  cleanup();
  selected.clear();
  history?.().clear();
  resetTrash?.(null);
  delayBranchDelete = undefined;
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (backend)
    expect(JSON.parse(await backend.shutdownWorkspaceLifecycle!()).status).toBe(
      "closed",
    );
  vi.unstubAllGlobals();
});

const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
const sticky = (boardId: string, title: string) =>
  api.createSticky({ boardId, x: 10, y: 20, title, body: doc(title) });
const line = (from: MapNodePosition, to: MapNodePosition, label: string) =>
  api.createUserEdge({
    boardId: from.boardId,
    fromPositionId: from.id,
    toPositionId: to.id,
    forwardLabel: label,
    backwardLabel: `${label} reverse`,
  });

async function mountBoard(
  boardId: string,
  nodeIds: string[],
  edgeIds: string[] = [],
) {
  const { ReactFlowProvider } = await renderer<{ ReactFlowProvider: unknown }>(
    "@xyflow/react",
  );
  setBoard(boardId);
  const view = render(
    createElement(ReactFlowProvider, null, createElement(MapCanvas)),
  );
  await waitFor(() => {
    expect(flow.nodes?.map((node) => node.id)).toEqual(
      expect.arrayContaining(nodeIds),
    );
    expect(flow.edges?.map((edge) => edge.id)).toEqual(
      expect.arrayContaining(edgeIds),
    );
  });
  return view.getByTestId("map-flow");
}

async function completeStickyExit(id: string) {
  const data = await waitFor(() => {
    const state = flow.nodes?.find((node) => node.id === `sticky:${id}`)?.data;
    expect(state?.isDeleting).toBe(true);
    return state!;
  });
  await act(async () => (data.onExitComplete as (id: string) => void)(id));
}

const replay = (step: "undo" | "redo") => act(() => history()[step]());

it("ボードを消して戻すと全 CASCADE 子の全列と付箋の印が一致する", async () => {
  const { id } = await api.createBoard(projectId, "Capture");
  const db = await openSqliteInChildProcess(
    path.join(workspacePath, "grimodex.db"),
  );
  try {
    await db
      .prepare(
        "INSERT INTO chat_sessions(id,project_id) VALUES ('session-capture',?)",
      )
      .run(projectId);
    await db.exec(`
      INSERT INTO chat_messages(id,session_id,role,content) VALUES ('msg-capture','session-capture','assistant','sample');
      INSERT INTO map_ai_branches(id,board_id,prompt,session_id,model,token_usage)
        VALUES ('branch-c','${id}','sample','session-capture','test',17);
      INSERT INTO map_stickies(id,board_id,ai_branch_id,ai_derived,source_chat_message_id,body)
        VALUES ('sticky-c','${id}','branch-c',1,'msg-capture','{"type":"doc","content":[]}');
      INSERT INTO authorship_spans(id,sticky_id,from_pos,to_pos,source,chat_msg_id,trace_id) VALUES
        ('ai-c','sticky-c',0,1,'ai','msg-capture','trace'), ('human-c','sticky-c',1,2,'human',NULL,NULL),
        ('unknown-c','sticky-c',2,3,'unknown',NULL,NULL);
      INSERT INTO chat_session_pinned_codex(id,session_id,sticky_id,with_children) VALUES ('pin-c','session-capture','sticky-c',1);
      INSERT INTO map_node_positions(id,board_id,node_ref_type,sticky_id,ai_branch_id,x,y,pinned,z_index) VALUES
        ('pos-c','${id}','sticky','sticky-c',NULL,1.25,-2.5,1,42), ('pos-b','${id}','ai_branch',NULL,'branch-c',0,1,0,1);
      INSERT INTO map_edges(id,board_id,from_position_id,to_position_id,labels,forward_label,backward_label)
        VALUES ('edge-c','${id}','pos-b','pos-c','["label"]','F','B');
      INSERT INTO map_frames(id,board_id,x,y,width,height,z_index) VALUES ('frame-c','${id}',1,2,3,4,11);
    `);
    const tables = await db
      .prepare(
        `WITH RECURSIVE children(name) AS (
      VALUES ('map_boards') UNION SELECT t.name FROM sqlite_schema t, pragma_foreign_key_list(t.name) fk
        JOIN children ON children.name=fk."table" WHERE t.type='table' AND fk.on_delete='CASCADE'
      ) SELECT name FROM children ORDER BY name`,
      )
      .all();
    const snapshot = async () => {
      const result: Record<string, unknown[]> = {};
      for (const { name } of tables) {
        const columns = (await db.prepare(`PRAGMA table_info(${name})`).all())
          .map((column) => String(column.name))
          .filter((key) => !["updated_at", "version"].includes(key));
        result[String(name)] = await db
          .prepare(`SELECT ${columns.join(",")} FROM ${name} ORDER BY id`)
          .all();
      }
      return result;
    };
    const before = await snapshot();
    const deleted = await api.deleteBoard(id);
    const after = await snapshot();
    for (const table of Object.keys(before))
      expect(after[table].length, table).toBeLessThan(before[table].length);
    await deleted.undo();
    expect(await snapshot()).toEqual(before);
    await deleted.redo();
    expect(await snapshot()).toEqual(after);
    await deleted.undo();
    expect(await snapshot()).toEqual(before);
  } finally {
    await db.close();
  }
});

it("AI 付箋の削除を戻すと印、枝、配置と線が戻り、編集後は消さない", async () => {
  const { id: boardId } = await api.createBoard(projectId, "AI capture");
  resetTrash(projectId);
  const { branch, positions } = await api.createAiBranch(
    boardId,
    "prompt",
    [],
    [{ title: "Derived", body: doc("Derived") }],
  );
  const position = positions.find((p) => p.stickyId)!;
  const id = position.stickyId!;
  const before = await api.getSticky(id);
  expect(before).toMatchObject({ aiDerived: 1, aiBranchId: branch.id });
  const edges = await api.listUserEdges(boardId);
  const canvas = await mountBoard(boardId, [`sticky:${id}`]);
  selected.add(`sticky:${id}`);
  fireEvent.keyDown(canvas, { key: "Delete" });
  await completeStickyExit(id);
  await waitFor(() => expect(history().past).toHaveLength(1));
  expect(await api.getSticky(id)).toBeUndefined();
  await replay("undo");
  expect(await api.getSticky(id)).toEqual(before);
  expect(await api.listNodePositions(boardId)).toContainEqual(position);
  expect(await api.listUserEdges(boardId)).toEqual(edges);
  expect(
    await rows("SELECT source FROM authorship_spans WHERE sticky_id=?", id),
  ).toEqual([{ source: "ai" }]);
  await api.updateSticky(id, { body: doc("edited") });
  await replay("redo");
  expect(await api.getSticky(id)).toMatchObject({
    body: doc("edited"),
    aiDerived: 1,
  });
  fireEvent.keyDown(canvas, { key: "Delete" });
  await completeStickyExit(id);
  await waitFor(() => expect(history().past).toHaveLength(1));
  await replay("undo");
  expect(await api.getSticky(id)).toMatchObject({
    body: doc("edited"),
    aiDerived: 1,
  });
});

it.each(["after bulk", "during branch deletion"] as const)(
  "bulk deletion replays when sticky exits finish %s",
  async (timing) => {
    const { id: boardId } = await api.createBoard(projectId, timing);
    resetTrash(projectId);
    const a = await sticky(boardId, "Deleted A");
    const b = await sticky(boardId, "Deleted B");
    const left = await sticky(boardId, "Remains left");
    const right = await sticky(boardId, "Remains right");
    const branch = await api.createAiBranch(
      boardId,
      "Branch",
      [],
      [{ title: "Derived", body: doc("Derived") }],
    );
    const branchPos = branch.positions.find(
      (p) => p.aiBranchId === branch.branch.id,
    )!;
    const scene = await api.upsertNodePosition({
      boardId,
      nodeRefType: "scene",
      treeNodeId: sceneId,
      x: 30,
      y: 40,
    });
    const frame = await api.createFrame({
      boardId,
      x: 20,
      y: 60,
      width: 300,
      height: 200,
    });
    const live = await line(left.position, right.position, "Remains");
    const removed = [
      await line(a.position, b.position, "Sticky to sticky"),
      await line(b.position, scene, "Sticky to scene"),
      await line(scene, left.position, "Scene to remaining sticky"),
      await line(branchPos, right.position, "Branch to remaining sticky"),
    ];
    const entities = [
      `sticky:${a.sticky.id}`,
      `sticky:${b.sticky.id}`,
      `scene:${sceneId}`,
      `frame:${frame.id}`,
      `ai_branch:${branch.branch.id}`,
    ];
    const edges = [live, ...removed].map((edge) => `user:${edge.id}`);
    const canvas = await mountBoard(boardId, entities, edges);
    for (const id of [...entities, ...edges]) selected.add(id);
    const earlier = {
      kind: "map" as const,
      label: "earlier",
      undo: vi.fn(),
      redo: vi.fn(),
    };
    history().push(earlier);

    const early = timing === "during branch deletion";
    let releaseBranch: (() => void) | undefined;
    if (early) {
      const waiting = new Promise<void>((resolve) => {
        releaseBranch = resolve;
      });
      delayBranchDelete = () => waiting;
    }
    // 削除の前の線（AI の枝の中の線を含む）。取り消しの後はこの id の集まりに戻る。
    const beforeEdges = await api.listUserEdges(boardId);
    fireEvent.keyDown(canvas, { key: "Delete" });
    const completeExits = async () => {
      await completeStickyExit(a.sticky.id);
      await waitFor(async () =>
        expect(await api.getSticky(a.sticky.id)).toBeUndefined(),
      );
      await completeStickyExit(b.sticky.id);
    };
    const labels = () => history().past.map((entry) => entry.label);
    if (early) {
      try {
        await completeExits();
        await waitFor(() =>
          expect(labels()).toEqual([
            "earlier",
            "複数削除",
            "Sticky削除",
            "Sticky削除",
          ]),
        );
      } finally {
        releaseBranch!();
      }
    } else {
      await waitFor(() =>
        expect(labels()).toEqual(["earlier", "複数削除", "AI Branch 削除"]),
      );
      await completeExits();
    }
    const removedLabels = early
      ? ["複数削除", "Sticky削除", "Sticky削除", "AI Branch 削除"]
      : ["複数削除", "AI Branch 削除", "Sticky削除", "Sticky削除"];
    await waitFor(() =>
      expect(labels()).toEqual(["earlier", ...removedLabels]),
    );
    expect(await api.listUserEdges(boardId)).toEqual([]);
    expect(await api.listFrames(boardId)).toEqual([]);
    expect(await api.listAiBranches(boardId)).toEqual([]);
    expect(await api.getSticky(b.sticky.id)).toBeUndefined();

    async function verifyUndo() {
      for (const label of [...removedLabels].reverse()) {
        expect(history().past.at(-1)?.label).toBe(label);
        await replay("undo");
      }
      expect(history().past).toContain(earlier);
      expect(history().future[0]?.label).toBe("複数削除");
      expect(await api.listNodePositions(boardId)).toContainEqual(
        expect.objectContaining({
          treeNodeId: sceneId,
          x: scene.x,
          y: scene.y,
        }),
      );
      expect(await api.listFrames(boardId)).toEqual([
        expect.objectContaining({
          id: frame.id,
          width: frame.width,
          height: frame.height,
        }),
      ]);
      const restored = await api.listUserEdges(boardId);
      expect(restored.map((edge) => edge.id).sort()).toEqual(
        beforeEdges.map((edge) => edge.id).sort(),
      );
      expect(restored).toEqual(
        expect.arrayContaining(
          beforeEdges.map(
            ({
              id,
              fromPositionId,
              toPositionId,
              forwardLabel,
              backwardLabel,
            }) =>
              expect.objectContaining({
                id,
                fromPositionId,
                toPositionId,
                forwardLabel,
                backwardLabel,
              }),
          ),
        ),
      );
      expect(restored).toEqual(expect.arrayContaining(removed.slice(0, 3)));
      expect(history().past).toEqual([earlier]);
      expect(history().future.map((entry) => entry.label)).toEqual(
        removedLabels,
      );
      expect(await api.getSticky(a.sticky.id)).toMatchObject({
        body: a.sticky.body,
      });
      expect(await api.getSticky(b.sticky.id)).toMatchObject({
        body: b.sticky.body,
      });
      expect(await api.listNodePositions(boardId)).toEqual(
        expect.arrayContaining(
          [a, b].map(({ sticky }) =>
            expect.objectContaining({ stickyId: sticky.id, x: 10, y: 20 }),
          ),
        ),
      );
      expect(await api.listAiBranches(boardId)).toContainEqual(
        expect.objectContaining({ id: branch.branch.id }),
      );
    }

    await verifyUndo();
    for (const label of removedLabels) {
      expect(history().future[0]?.label).toBe(label);
      await replay("redo");
    }
    expect(labels()).toEqual(["earlier", ...removedLabels]);
    expect(history().future).toEqual([]);
    expect(await api.getSticky(a.sticky.id)).toBeUndefined();
    expect(await api.getSticky(b.sticky.id)).toBeUndefined();
    expect(await api.listFrames(boardId)).toEqual([]);
    expect(await api.listUserEdges(boardId)).toEqual([]);
    await verifyUndo();
  },
);

it("replays edge creation with the labels saved before undo", async () => {
  const { id: boardId } = await api.createBoard(projectId, "Labeled edge");
  const a = await sticky(boardId, "From");
  const b = await sticky(boardId, "To");
  const source = `sticky:${a.sticky.id}`;
  const target = `sticky:${b.sticky.id}`;
  await mountBoard(boardId, [source, target]);
  await act(async () =>
    flow.onConnect!({ source, target, sourceHandle: null, targetHandle: null }),
  );
  const [edge] = await api.listUserEdges(boardId);
  const save = flow.edges!.find((e) => e.id === `user:${edge.id}`)!.data!
    .onLabelSave as (
    field: "forwardLabel" | "backwardLabel",
    label: string,
  ) => Promise<void>;
  await act(async () => {
    await save("forwardLabel", "Saved forward");
    await save("backwardLabel", "Saved backward");
  });
  await replay("undo");
  expect(await api.listUserEdges(boardId)).toEqual([]);
  await replay("redo");
  expect(await api.listUserEdges(boardId)).toEqual([
    expect.objectContaining({
      id: edge.id,
      forwardLabel: "Saved forward",
      backwardLabel: "Saved backward",
    }),
  ]);
});

it("replays edge creation after bulk delete restores the original sticky position ID", async () => {
  const { id: boardId } = await api.createBoard(projectId, "Missing endpoint");
  const a = await sticky(boardId, "Deleted endpoint");
  const b = await sticky(boardId, "Remaining endpoint");
  const { branch } = await api.createAiBranch(boardId, "Branch", [], []);
  const source = `sticky:${a.sticky.id}`;
  const target = `sticky:${b.sticky.id}`;
  const branchNode = `ai_branch:${branch.id}`;
  const canvas = await mountBoard(boardId, [source, target, branchNode]);
  const earlier = {
    kind: "map" as const,
    label: "earlier",
    undo: vi.fn(),
    redo: vi.fn(),
  };
  history().push(earlier);
  await act(async () =>
    flow.onConnect!({ source, target, sourceHandle: null, targetHandle: null }),
  );
  const edgeCreation = history().past.at(-1)!;
  expect(edgeCreation.label).toBe("エッジ作成");
  const [edge] = await api.listUserEdges(boardId);
  for (const id of [source, branchNode, `user:${edge.id}`]) selected.add(id);

  // Hold the branch deletion so the sticky exit can complete first.
  let releaseBranch!: () => void;
  const waiting = new Promise<void>((resolve) => {
    releaseBranch = resolve;
  });
  delayBranchDelete = () => waiting;
  fireEvent.keyDown(canvas, { key: "Delete" });
  try {
    await completeStickyExit(a.sticky.id);
    await waitFor(() =>
      expect(history().past.at(-1)?.label).toBe("Sticky削除"),
    );
  } finally {
    releaseBranch();
  }
  await waitFor(() =>
    expect(history().past.at(-1)?.label).toBe("AI Branch 削除"),
  );
  expect(history().past).toHaveLength(4);
  await replay("undo");
  expect(await api.listUserEdges(boardId)).toEqual([]);
  await replay("undo");
  expect(await api.listUserEdges(boardId)).toEqual([edge]);
  const positions = await api.listNodePositions(boardId);
  expect(positions.find((p) => p.stickyId === a.sticky.id)?.id).toBe(
    a.position.id,
  );
  expect(history().past).toEqual([earlier, edgeCreation]);
  await replay("undo");
  const future = history().future;
  expect(future[0]).toBe(edgeCreation);

  const warning = vi.spyOn(toast, "warning").mockImplementation(() => "");
  for (let cycle = 1; cycle <= 2; cycle++) {
    await replay("redo");
    expect(await api.listUserEdges(boardId)).toEqual([
      expect.objectContaining({
        id: edge.id,
        fromPositionId: a.position.id,
        toPositionId: b.position.id,
      }),
    ]);
    expect(flow.edges?.map((e) => e.id)).toContain(`user:${edge.id}`);
    expect(warning).not.toHaveBeenCalled();
    expect(history().past).toEqual([earlier, edgeCreation]);
    expect(history().future).toEqual(future.slice(1));
    await replay("undo");
    expect(history().past).toEqual([earlier]);
    expect(history().future).toEqual(future);
  }
});

it.each(["body", "color"] as const)(
  "取り消した付箋を%sの変更の後に昇格できる",
  async (change) => {
    const { id: boardId } = await api.createBoard(projectId, "Promote undo");
    resetTrash(projectId);
    const { sticky: card, position } = await sticky(boardId, "Promote me");
    const id = card.id;
    const canvas = await mountBoard(boardId, [`sticky:${id}`]);
    selected.add(`sticky:${id}`);
    fireEvent.keyDown(canvas, { key: "Delete" });
    await completeStickyExit(id);
    await waitFor(() => expect(history().past).toHaveLength(1));
    await replay("undo");
    expect(await api.getSticky(id)).toBeDefined();
    if (change === "body") {
      await api.updateSticky(id, { body: doc("edited") });
    } else {
      await api.updateSticky(id, { colorSlot: 3 });
    }
    await expect(
      api.promoteSticky(id, position.id, "note", { projectId }),
    ).resolves.toMatchObject({ newEntityId: expect.any(String) });
    expect(await api.getSticky(id)).toBeUndefined();
  },
);

it("取り消した付箋を枝から採用した後に昇格できる", async () => {
  const { id: boardId } = await api.createBoard(projectId, "Adopt promote");
  resetTrash(projectId);
  const { positions } = await api.createAiBranch(
    boardId,
    "prompt",
    [],
    [{ title: "Derived", body: doc("Derived") }],
  );
  const position = positions.find((p) => p.stickyId)!;
  const id = position.stickyId!;
  const canvas = await mountBoard(boardId, [`sticky:${id}`]);
  selected.add(`sticky:${id}`);
  fireEvent.keyDown(canvas, { key: "Delete" });
  await completeStickyExit(id);
  await waitFor(() => expect(history().past).toHaveLength(1));
  await replay("undo");
  expect(await api.getSticky(id)).toBeDefined();
  await api.adoptSticky(id);
  await expect(
    api.promoteSticky(id, position.id, "note", { projectId }),
  ).resolves.toMatchObject({ newEntityId: expect.any(String) });
  expect(await api.getSticky(id)).toBeUndefined();
});

it("昇格の後のやり直しは断られ、線と配置は変わらない", async () => {
  const { id: boardId } = await api.createBoard(projectId, "Promote redo");
  resetTrash(projectId);
  const { sticky: card, position } = await sticky(boardId, "Promoted");
  const id = card.id;
  const other = await sticky(boardId, "Other");
  const edge = await line(position, other.position, "Kept");
  const canvas = await mountBoard(boardId, [`sticky:${id}`]);
  selected.add(`sticky:${id}`);
  fireEvent.keyDown(canvas, { key: "Delete" });
  await completeStickyExit(id);
  await waitFor(() => expect(history().past).toHaveLength(1));
  await replay("undo");
  expect(history().future).toHaveLength(1);
  await api.promoteSticky(id, position.id, "note", { projectId });
  const edgesBefore = await api.listUserEdges(boardId);
  const positionsBefore = await api.listNodePositions(boardId);
  await replay("redo");
  expect(await api.getSticky(id)).toBeUndefined();
  expect(await api.listUserEdges(boardId)).toEqual(edgesBefore);
  expect(await api.listUserEdges(boardId)).toContainEqual(
    expect.objectContaining({ id: edge.id }),
  );
  expect(await api.listNodePositions(boardId)).toEqual(positionsBefore);
  // 版の衝突で断られた段は、履歴の既存の規則で外れる（全機能共通）。
  expect(history().future).toHaveLength(0);
});

it("複数削除のやり直しが断られた時は、取り消しで戻した線が残る", async () => {
  const { id: boardId } = await api.createBoard(
    projectId,
    "Bulk redo rejected",
  );
  resetTrash(projectId);
  const left = await sticky(boardId, "Left");
  const right = await sticky(boardId, "Right");
  const edge = await line(left.position, right.position, "Kept until redo");
  await api.upsertNodePosition({
    boardId,
    nodeRefType: "scene",
    treeNodeId: sceneId,
    x: 30,
    y: 40,
  });
  const canvas = await mountBoard(
    boardId,
    [
      `sticky:${left.sticky.id}`,
      `sticky:${right.sticky.id}`,
      `scene:${sceneId}`,
    ],
    [`user:${edge.id}`],
  );
  selected.add(`scene:${sceneId}`);
  selected.add(`user:${edge.id}`);
  fireEvent.keyDown(canvas, { key: "Delete" });
  await waitFor(() => expect(history().past).toHaveLength(1));
  await replay("undo");
  expect(await api.listUserEdges(boardId)).toHaveLength(1);
  // 取り消しの後に配置を変え、やり直しを版の衝突にする。
  await api.upsertNodePosition({
    boardId,
    nodeRefType: "scene",
    treeNodeId: sceneId,
    x: 500,
    y: 600,
  });
  expect(history().future).toHaveLength(1);
  const edgesBefore = await api.listUserEdges(boardId);
  const positionsBefore = await api.listNodePositions(boardId);
  await replay("redo");
  expect(history().future).toHaveLength(0);
  expect(await api.listUserEdges(boardId)).toEqual(edgesBefore);
  expect(await api.listNodePositions(boardId)).toEqual(positionsBefore);
});

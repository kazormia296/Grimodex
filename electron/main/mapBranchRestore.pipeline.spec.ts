// @vitest-environment happy-dom
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type {
  CommandArgs,
  Envelope,
  NapiBackendLike,
} from "../shared/ipcContract.js";
import type {
  AuthorshipSpan,
  MapAiBranch,
  MapEdge,
  MapNodePosition,
  MapSticky,
} from "../shared/readDomain/db/schema.js";

const handlers = vi.hoisted(
  () => new Map<string, (...args: unknown[]) => unknown>(),
);
vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => tmpdir(),
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: () => [],
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(channel, handler),
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "map-branch-restore-test",
  recordChangeEvent: vi.fn(),
}));

type Snapshot = {
  branch: MapAiBranch;
  branchPosition: MapNodePosition;
  stickies: MapSticky[];
  stickyPositions: MapNodePosition[];
  edges: MapEdge[];
  spans: AuthorshipSpan[];
};
type Receipt = { maintenanceTransactionId: string; undoJournalId: string };
type Context = { requestId: string };
type Replay = "undo" | "redo";
type Lease = { acquire(): Context; committed(): void };
type Command = { kind: "map"; label: string } & Record<
  Replay,
  () => Promise<void>
>;
type Restoration = { edges: MapEdge[] | null; missingEdgeCount: number };

interface MapApi {
  createBoard(projectId: string, title: string): Promise<{ id: string }>;
  createSticky(input: {
    boardId: string;
    x: number;
    y: number;
  }): Promise<{ position: MapNodePosition }>;
  createAiBranch(
    boardId: string,
    prompt: string,
    seeds: string[],
    cards: { title: string; body: string }[],
  ): Promise<{
    branch: MapAiBranch;
    positions: MapNodePosition[];
    writeReceipt: Receipt;
  }>;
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
  updateUserEdge(
    id: string,
    input: { forwardLabel: string },
  ): Promise<MapEdge | undefined>;
  upsertNodePosition(input: {
    boardId: string;
    x: number;
    y: number;
    nodeRefType: "scene" | "codex";
    treeNodeId?: string;
    codexEntryId?: string;
  }): Promise<MapNodePosition>;
  deleteNodePosition(id: string): Promise<void>;
  listUserEdges(boardId: string): Promise<MapEdge[]>;
  getAiBranchSnapshot(id: string): Promise<Snapshot | null>;
  deleteAiBranch(id: string): Promise<Receipt>;
  eraseAiBranchSnapshot(snapshot: Snapshot): Promise<Receipt>;
  createMapHistoryWriteLease(origin: Replay, receipt: Receipt): Lease;
}

interface Guard {
  pushMapDeletionHistory(command: Command): void;
  restoreAiBranchForHistory(
    snapshot: Snapshot,
    lease: Lease,
  ): Promise<Restoration>;
  deleteAiBranchForHistory(snapshot: Snapshot, context: Context): Promise<void>;
  eraseAiBranchForHistory(
    snapshot: Snapshot,
    context: Context,
    notice: "stickyRedoDeleteBlocked" | "aiBranchUndoBlocked",
  ): Promise<Set<string>>;
}

// The Native pipeline config supplies the renderer alias without pulling renderer modules into Electron tsc.
async function renderer<T>(specifier: string): Promise<T> {
  return import(specifier);
}
const addon = join(
  __dirname,
  "..",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const { Backend } = createRequire(import.meta.url)(addon) as {
  Backend: new (appData: string) => NapiBackendLike;
};

let backend: NapiBackendLike;
let route: (command: string, args?: CommandArgs) => Promise<Envelope>;
let api: MapApi;
let guard: Guard;
let history: () => {
  clear(): void;
  undo(): Promise<void>;
  redo(): Promise<void>;
  canUndo: boolean;
  canRedo: boolean;
};
let setWorkspace: (
  identity: { path: string; openRevision: number } | null,
) => void;
let projectId: string;
let foreignProjectId: string;
let sceneId: string;
let codexId: string;

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(envelope.error);
  return envelope.value as T;
}

async function rows(sql: string, ...params: string[]) {
  return ok<{ rows: { id: string }[] }>(
    await route("db_execute", { sql, params, method: "all" }),
  ).rows;
}

beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), "grimodex-map-branch-restore-"));
  backend = new Backend(join(root, "app-data"));
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { activateThroughMain } =
    await import("./profileActivation.test.support.js");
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
  const handle = handlers.get(IPC.invoke) as (
    ...args: unknown[]
  ) => Promise<Envelope>;
  const event = {
    sender: { id: 7, isDestroyed: () => false, once: () => undefined },
  };
  route = (command, args = {}) => handle(event, command, args);
  const seeded = ok<{ path: string; projectId: string }>(
    await route("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  );
  projectId = seeded.projectId;
  ok(await route("open_workspace", { path: seeded.path }));
  expect(await activateThroughMain(backend, gate)).toEqual({
    status: "activated",
  });
  vi.stubGlobal("grimodex", { invoke: route });

  api = await renderer<MapApi>("@/features/map/mapApi");
  guard = await renderer<Guard>("@/features/map/mapUndoGuard");
  ({ setCurrentWorkspaceIdentity: setWorkspace } = await renderer<{
    setCurrentWorkspaceIdentity: typeof setWorkspace;
  }>("@/runtime/workspaceIdentity"));
  setWorkspace({ path: seeded.path, openRevision: 1 });
  const { useGlobalHistoryStore } = await renderer<{
    useGlobalHistoryStore: { getState: typeof history };
  }>("@/store/globalHistoryStore");
  history = useGlobalHistoryStore.getState;

  [{ id: sceneId }] = await rows(
    "SELECT id FROM tree_nodes WHERE project_id = ? AND node_type = 'scene' ORDER BY id LIMIT 1",
    projectId,
  );
  [{ id: codexId }] = await rows(
    "SELECT id FROM codex_entries WHERE project_id = ? ORDER BY id LIMIT 1",
    projectId,
  );
  const { createProject } = await renderer<{
    createProject(input: {
      id: string;
      title: string;
    }): Promise<{ id: string }>;
  }>("@/features/project/api");
  ({ id: foreignProjectId } = await createProject({
    id: crypto.randomUUID(),
    title: "Other project",
  }));
});

beforeEach(() => history().clear());

afterAll(async () => {
  try {
    if (backend)
      expect(
        JSON.parse(await backend.shutdownWorkspaceLifecycle!()).status,
      ).toBe("closed");
  } finally {
    setWorkspace?.(null);
    vi.unstubAllGlobals();
  }
});

const peers = ["scene", "codex", "sticky", "ai_branch"] as const;
type Peer = (typeof peers)[number];

async function placePeer(boardId: string, peer: Peer) {
  const location = { boardId, x: 500, y: 0 };
  switch (peer) {
    case "scene":
      return api.upsertNodePosition({
        ...location,
        nodeRefType: peer,
        treeNodeId: sceneId,
      });
    case "codex":
      return api.upsertNodePosition({
        ...location,
        nodeRefType: peer,
        codexEntryId: codexId,
      });
    case "sticky":
      return (await api.createSticky(location)).position;
    case "ai_branch":
      return (await api.createAiBranch(boardId, "Other branch", [], []))
        .positions[0];
  }
}

async function fixture(peer: Peer = "scene") {
  const { id: boardId } = await api.createBoard(projectId, "Restore");
  const created = await api.createAiBranch(
    boardId,
    "Ideas",
    [],
    [
      {
        title: "Generated card",
        body: JSON.stringify({
          type: "doc",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "Draft" }] },
          ],
        }),
      },
    ],
  );
  const [branch, sticky] = created.positions;
  const other = await placePeer(boardId, peer);
  return { boardId, created, branch, sticky, other };
}

function connect(from: MapNodePosition, to: MapNodePosition) {
  return api.createUserEdge({
    boardId: from.boardId,
    fromPositionId: from.id,
    toPositionId: to.id,
    forwardLabel: "Cause",
    backwardLabel: "Effect",
  });
}

async function capture(branchId: string) {
  const snapshot = await api.getAiBranchSnapshot(branchId);
  if (!snapshot) throw new Error("Expected branch snapshot");
  expect(snapshot.spans).toHaveLength(1);
  return snapshot;
}

const modes = ["bulk", "branch only"] as const;
type Mode = (typeof modes)[number];

async function deleteWithHistory(snapshot: Snapshot, mode: Mode) {
  const receipt =
    mode === "bulk"
      ? await api.eraseAiBranchSnapshot(snapshot)
      : await api.deleteAiBranch(snapshot.branch.id);
  const undoLease = api.createMapHistoryWriteLease("undo", receipt);
  const redoLease = api.createMapHistoryWriteLease("redo", receipt);
  let restored: Restoration | undefined;
  guard.pushMapDeletionHistory({
    kind: "map",
    label: mode,
    async undo() {
      restored = await guard.restoreAiBranchForHistory(snapshot, undoLease);
    },
    async redo() {
      if (mode === "bulk") {
        await guard.eraseAiBranchForHistory(
          snapshot,
          redoLease.acquire(),
          "stickyRedoDeleteBlocked",
        );
      } else {
        await guard.deleteAiBranchForHistory(snapshot, redoLease.acquire());
      }
      redoLease.committed();
    },
  });
  return () => restored;
}

const directions = [
  "branch to peer",
  "peer to branch",
  "sticky to peer",
  "peer to sticky",
] as const;
const cases = modes.flatMap((mode) =>
  directions.flatMap((direction) =>
    peers.map((peer) => ({ mode, direction, peer })),
  ),
);

it.each(cases)(
  "$mode / $direction / $peer restores edges and can replay again",
  async ({ mode, direction, peer }) => {
    const { boardId, created, branch, sticky, other } = await fixture(peer);
    const endpoint = direction.includes("branch") ? branch : sticky;
    const [from, to] = direction.startsWith("peer")
      ? [other, endpoint]
      : [endpoint, other];
    const line = await connect(from, to);
    const snapshot = await capture(created.branch.id);
    expect(snapshot.edges).toContainEqual(line);
    expect(snapshot.edges).toHaveLength(2);
    const restoration = await deleteWithHistory(snapshot, mode);
    const survives = mode === "branch only" && endpoint === sticky;
    expect(await api.listUserEdges(boardId)).toEqual(survives ? [line] : []);
    const expectedLine = survives
      ? await api.updateUserEdge(line.id, {
          forwardLabel: "Edited after deletion",
        })
      : line;
    expect(expectedLine).toBeDefined();

    for (const undo of [true, false, true]) {
      if (undo) {
        await history().undo();
        expect(history().canRedo).toBe(true);
        expect(restoration()).toEqual({
          missingEdgeCount: 0,
          edges: expect.arrayContaining([
            expectedLine,
            ...snapshot.edges.filter((edge) => edge.id !== line.id),
          ]),
        });
        const saved = await capture(created.branch.id);
        expect(saved.stickies).toEqual(snapshot.stickies);
        expect(saved.stickyPositions).toEqual(snapshot.stickyPositions);
        expect(saved.spans).toEqual(snapshot.spans);
      } else {
        await history().redo();
        expect(history().canUndo).toBe(true);
        expect(await api.getAiBranchSnapshot(created.branch.id)).toBeNull();
        expect(await api.listUserEdges(boardId)).toEqual(
          survives ? [expectedLine] : [],
        );
      }
    }
  },
);

it.each(modes)(
  "%s skips a missing endpoint and reports the saved edge count",
  async (mode) => {
    const { created, branch, other } = await fixture();
    const lost = await connect(other, branch);
    const snapshot = await capture(created.branch.id);
    const restoration = await deleteWithHistory(snapshot, mode);
    await api.deleteNodePosition(other.id);
    await history().undo();
    expect(restoration()).toEqual({
      missingEdgeCount: 1,
      edges: snapshot.edges.filter((edge) => edge.id !== lost.id),
    });
    expect(await capture(created.branch.id)).toEqual({
      ...snapshot,
      edges: snapshot.edges.filter((edge) => edge.id !== lost.id),
    });
    await history().redo();
    expect(await api.getAiBranchSnapshot(created.branch.id)).toBeNull();
  },
);

it.each(["new edge", "edited label"] as const)(
  "redo still refuses a %s after restoring a branch",
  async (edit) => {
    const { boardId, created, branch, other } = await fixture();
    const line = await connect(other, branch);
    const snapshot = await capture(created.branch.id);
    await deleteWithHistory(snapshot, "bulk");
    await history().undo();
    if (edit === "new edge") await connect(branch, other);
    else
      await api.updateUserEdge(line.id, { forwardLabel: "Added after undo" });
    const before = await boardRows(boardId);
    await history().redo();
    expect(await boardRows(boardId)).toEqual(before);
  },
);

async function boardRows(boardId: string) {
  return Promise.all([
    rows(
      "SELECT * FROM map_ai_branches WHERE board_id = ? ORDER BY id",
      boardId,
    ),
    rows("SELECT * FROM map_stickies WHERE board_id = ? ORDER BY id", boardId),
    rows(
      "SELECT * FROM map_node_positions WHERE board_id = ? ORDER BY id",
      boardId,
    ),
    rows("SELECT * FROM map_edges WHERE board_id = ? ORDER BY id", boardId),
    rows(
      "SELECT a.* FROM authorship_spans a JOIN map_stickies s ON s.id = a.sticky_id WHERE s.board_id = ? ORDER BY a.id",
      boardId,
    ),
  ]);
}

it.each(
  modes.flatMap((mode) =>
    [false, true].map((foreignProject) => ({ mode, foreignProject })),
  ),
)(
  "$mode rejects foreign placements atomically (different project: $foreignProject)",
  async ({ mode, foreignProject }) => {
    const { boardId, created, branch, other } = await fixture();
    const line = await connect(branch, other);
    const snapshot = await capture(created.branch.id);
    const { id: outsideBoardId } = await api.createBoard(
      foreignProject ? foreignProjectId : projectId,
      "Outside",
    );
    const outside = await placePeer(outsideBoardId, "sticky");
    const receipt =
      mode === "bulk"
        ? await api.eraseAiBranchSnapshot(snapshot)
        : await api.deleteAiBranch(snapshot.branch.id);
    const before = await boardRows(boardId);
    const outsideBefore = await boardRows(outsideBoardId);
    await expect(
      guard.restoreAiBranchForHistory(
        {
          ...snapshot,
          edges: [
            ...snapshot.edges.filter((edge) => edge.id !== line.id),
            { ...line, toPositionId: outside.id },
          ],
        },
        api.createMapHistoryWriteLease("undo", receipt),
      ),
    ).rejects.toThrow("references a foreign position");
    expect(await boardRows(boardId)).toEqual(before);
    expect(await boardRows(outsideBoardId)).toEqual(outsideBefore);
  },
);

it("can undo AI generation again after redoing it with an external edge", async () => {
  const { created, branch, other, boardId } = await fixture();
  const line = await connect(other, branch);
  const snapshot = await capture(created.branch.id);
  const undoLease = api.createMapHistoryWriteLease(
    "undo",
    created.writeReceipt,
  );
  const redoLease = api.createMapHistoryWriteLease(
    "redo",
    created.writeReceipt,
  );
  guard.pushMapDeletionHistory({
    kind: "map",
    label: "Generate branch",
    async undo() {
      await guard.eraseAiBranchForHistory(
        snapshot,
        undoLease.acquire(),
        "aiBranchUndoBlocked",
      );
      undoLease.committed();
    },
    async redo() {
      const restored = await guard.restoreAiBranchForHistory(
        snapshot,
        redoLease,
      );
      expect(restored.missingEdgeCount).toBe(0);
      expect(restored.edges).toContainEqual(line);
    },
  });

  await history().undo();
  expect(await api.listUserEdges(boardId)).toEqual([]);
  await history().redo();
  expect(await api.listUserEdges(boardId)).toContainEqual(line);
  await history().undo();
  expect(history().canRedo).toBe(true);
  expect(await api.listUserEdges(boardId)).toEqual([]);
  expect(await api.getAiBranchSnapshot(created.branch.id)).toBeNull();
});

// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Editor } from "@tiptap/core";
import type {
  AuthorshipSpan,
  MapAiBranch,
  MapEdge,
  MapNodePosition,
  MapSticky,
} from "../shared/readDomain/db/schema.js";
import type {
  CommandArgs,
  Envelope,
  NapiBackendLike,
} from "../shared/ipcContract.js";

const handlers = vi.hoisted(
  () => new Map<string, (...args: unknown[]) => unknown>(),
);
vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => os.tmpdir(),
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
const { notice, record } = vi.hoisted(() => ({
  notice: vi.fn(),
  record: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: notice } }));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "map-history-test",
  recordChangeEvent: record,
}));

type StickyWithPosition = { sticky: MapSticky; position: MapNodePosition };
type BranchSnapshot = {
  branch: MapAiBranch;
  branchPosition: MapNodePosition;
  stickies: MapSticky[];
  stickyPositions: MapNodePosition[];
  edges: MapEdge[];
  spans: AuthorshipSpan[];
};
type EdgeInput = Pick<
  MapEdge,
  "boardId" | "fromPositionId" | "toPositionId"
> & { id?: string };
type EdgeLabels = Pick<MapEdge, "forwardLabel" | "backwardLabel">;
type Receipt = { maintenanceTransactionId: string; undoJournalId: string };
type Context = { requestId: string };
type Command = {
  kind: "map";
  label: string;
  retainOnVersionConflict?: boolean;
  undo(): Promise<void>;
  redo(): Promise<void>;
};
type StickyDraft = {
  dirty: boolean;
  markDirty(body: string): void;
  save(): Promise<void>;
  setPersist(persist: (body: string) => Promise<void>): void;
};
interface MapApi {
  createBoard(projectId: string, title: string): Promise<{ id: string }>;
  createSticky(input: {
    boardId: string;
    x: number;
    y: number;
    id?: string;
    paletteId?: string;
    colorSlot?: number;
    title?: string;
    body?: string;
  }): Promise<StickyWithPosition>;
  getSticky(id: string): Promise<MapSticky | undefined>;
  updateSticky(
    id: string,
    update: Partial<Pick<MapSticky, "title" | "body" | "colorSlot">>,
  ): Promise<MapSticky>;
  deleteSticky(id: string): Promise<void>;
  adoptSticky(id: string): Promise<unknown>;
  createUserEdge(
    input: EdgeInput &
      Partial<EdgeLabels & Pick<MapEdge, "style" | "color" | "direction">>,
  ): Promise<MapEdge>;
  updateUserEdge(id: string, update: Partial<EdgeLabels>): Promise<MapEdge>;
  createAiBranch(
    boardId: string,
    prompt: string,
    seeds: string[],
    cards: { title: string; body: string }[],
  ): Promise<{ branch: MapAiBranch; writeReceipt: Receipt }>;
  deleteAiBranch(id: string, context?: Context): Promise<Receipt>;
  getAiBranchSnapshot(id: string): Promise<BranchSnapshot>;
  restoreAiBranchSnapshot(
    snapshot: BranchSnapshot,
    context: Context,
  ): Promise<Receipt>;
  eraseAiBranchSnapshot(
    snapshot: BranchSnapshot,
    context?: Context,
    expected?: Pick<BranchSnapshot, "stickies" | "edges">,
  ): Promise<Receipt>;
  createMapHistoryWriteLease(
    origin: "undo" | "redo",
    receipt: Receipt,
  ): { acquire(): Context; committed(): void };
}
interface Guard {
  pushMapDeletionHistory(command: Command): void;
  deleteAiBranchForHistory(
    snapshot: BranchSnapshot,
    context: Context,
  ): Promise<void>;
  deleteStickyForHistory(
    sticky: MapSticky,
    notice: string,
    edge?: MapEdge,
  ): Promise<void>;
  eraseAiBranchForHistory(
    snapshot: BranchSnapshot,
    context: Context,
    notice: string,
  ): Promise<Set<string>>;
}

// Load renderer modules with the pipeline config's alias, independently of the Electron tsc project.
async function renderer<T>(specifier: string): Promise<T> {
  return import(specifier);
}

const base = path.resolve(__dirname, "..", "..");
const addon = path.join(
  base,
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const { Backend: NativeBackend } = createRequire(import.meta.url)(addon) as {
  Backend: new (appData: string) => NapiBackendLike;
};

let api: MapApi;
let guard: Guard;
let getHistory: () => {
  past: Command[];
  future: Command[];
  isReplaying: boolean;
  clear(): void;
  undo(): Promise<void>;
  redo(): Promise<void>;
  push(command: Command): void;
};
let makeDraft: (id: string, body: string) => StickyDraft;
let registerDraft: (participant: {
  id: string;
  scope: { kind: string; entityId: string };
  isDirty(): boolean;
  flush(): Promise<void>;
}) => () => void;
let isVersionConflictError: (err: unknown) => boolean;
let root: string;
let backend: NapiBackendLike;
let projectId: string;
let route: (command: string, args?: CommandArgs) => Promise<Envelope>;
let interceptor:
  | ((command: string, args: CommandArgs) => Promise<Envelope>)
  | undefined;
const statements: string[] = [];

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(envelope.error);
  return envelope.value as T;
}

beforeAll(async () => {
  root = mkdtempSync(path.join(os.tmpdir(), "grimodex-map-undo-"));
  backend = new NativeBackend(path.join(root, "app-data"));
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
  expect(gate.restricted).toBe(true);
  vi.stubGlobal("grimodex", {
    invoke(command: string, args: CommandArgs = {}) {
      if (command === "db_execute") statements.push(String(args.sql));
      return (interceptor ?? route)(command, args);
    },
  });

  api = await renderer<MapApi>("@/features/map/mapApi");
  guard = await renderer<Guard>("@/features/map/mapUndoGuard");
  const { setCurrentWorkspaceIdentity } = await renderer<{
    setCurrentWorkspaceIdentity(identity: {
      path: string;
      openRevision: number;
    }): void;
  }>("@/runtime/workspaceIdentity");
  setCurrentWorkspaceIdentity({ path: seeded.path, openRevision: 1 });
  const { useGlobalHistoryStore } = await renderer<{
    useGlobalHistoryStore: { getState: typeof getHistory };
  }>("@/store/globalHistoryStore");
  getHistory = useGlobalHistoryStore.getState;
  ({ createStickyDraftController: makeDraft } = await renderer<{
    createStickyDraftController: typeof makeDraft;
  }>("@/features/sticky/stickyDraftController"));
  ({ registerQuiescenceParticipant: registerDraft } = await renderer<{
    registerQuiescenceParticipant: typeof registerDraft;
  }>("@/application/lifecycle/quiescenceParticipants"));
  ({ isVersionConflictError } = await renderer<{
    isVersionConflictError: typeof isVersionConflictError;
  }>("@/lib/versionConflict"));
});

afterAll(async () => {
  try {
    if (backend)
      expect(
        JSON.parse(await backend.shutdownWorkspaceLifecycle!()).status,
      ).toBe("closed");
  } finally {
    vi.unstubAllGlobals();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

beforeEach(() => {
  getHistory().clear();
  statements.length = 0;
  interceptor = undefined;
  notice.mockClear();
  record.mockClear();
});

async function rows(
  sql: string,
  ...params: string[]
): Promise<Record<string, unknown>[]> {
  return ok<{ rows: Record<string, unknown>[] }>(
    await route("db_execute", { sql, params, method: "all" }),
  ).rows;
}

async function boardRows(boardId: string) {
  const tables = [
    "map_ai_branches",
    "map_stickies",
    "map_node_positions",
    "map_edges",
  ];
  return Promise.all([
    ...tables.map((table) =>
      rows(`SELECT * FROM ${table} WHERE board_id = ? ORDER BY id`, boardId),
    ),
    rows(
      "SELECT s.* FROM authorship_spans s JOIN map_stickies m ON m.id = s.sticky_id WHERE m.board_id = ? ORDER BY s.id",
      boardId,
    ),
  ]);
}

const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

const modes = [
  "stickyCreate",
  "branchStickyCreate",
  "stickyDelete",
  "aiBranchGenerate",
  "aiBranchBulkDelete",
] as const;
type Mode = (typeof modes)[number];

async function fixture(mode: Mode) {
  const { id: boardId } = await api.createBoard(projectId, mode);
  const anchor = await api.createSticky({ boardId, x: 0, y: 0 });
  const deleting = mode === "stickyDelete" || mode === "aiBranchBulkDelete";
  const replay: "undo" | "redo" = deleting ? "redo" : "undo";
  const label = `map.history.${mode}`;
  const isBranch = mode === "aiBranchGenerate" || mode === "aiBranchBulkDelete";
  const noticeKey = deleting
    ? "stickyRedoDeleteBlocked"
    : isBranch
      ? "aiBranchUndoBlocked"
      : "stickyCreateBlocked";
  if (isBranch) {
    const created = await api.createAiBranch(
      boardId,
      "Ideas",
      [],
      [
        { title: "First idea", body: doc("First idea") },
        { title: "Second idea", body: doc("Second idea") },
      ],
    );
    const snapshot = await api.getAiBranchSnapshot(created.branch.id);
    const sticky = snapshot.stickies[1];
    const position = snapshot.stickyPositions.find(
      (pos) => pos.stickyId === sticky.id,
    )!;
    const edge = snapshot.edges.find(
      (edge) => edge.toPositionId === position.id,
    )!;
    const receipt = deleting
      ? await api.eraseAiBranchSnapshot(snapshot)
      : created.writeReceipt;
    const eraseLease = api.createMapHistoryWriteLease(replay, receipt);
    const restoreLease = api.createMapHistoryWriteLease(
      deleting ? "undo" : "redo",
      receipt,
    );
    const erase = async () => {
      await guard.eraseAiBranchForHistory(
        snapshot,
        eraseLease.acquire(),
        noticeKey,
      );
      eraseLease.committed();
    };
    const restore = async () => {
      await api.restoreAiBranchSnapshot(snapshot, restoreLease.acquire());
      restoreLease.committed();
    };
    const command: Command = {
      kind: "map",
      label,
      undo: deleting ? restore : erase,
      redo: deleting ? erase : restore,
    };
    return {
      command,
      replay,
      boardId,
      anchor,
      sticky,
      edge,
      position: () => position,
      snapshot,
      eraseLease,
      noticeKey,
    };
  }

  const input = {
    boardId,
    x: 100,
    y: 0,
    ...(deleting && { title: "Old title", body: doc("Old body") }),
  };
  const created = await api.createSticky(input);
  const { sticky } = created;
  let { position } = created;
  const edge =
    mode === "branchStickyCreate"
      ? await api.createUserEdge({
          boardId,
          fromPositionId: anchor.position.id,
          toPositionId: position.id,
        })
      : undefined;
  if (deleting) await api.deleteSticky(sticky.id);
  const erase = () => guard.deleteStickyForHistory(sticky, noticeKey, edge);
  const restore = async () => {
    ({ position } = await api.createSticky({
      id: sticky.id,
      boardId,
      x: created.position.x,
      y: created.position.y,
      paletteId: sticky.paletteId,
      colorSlot: sticky.colorSlot,
      title: sticky.title ?? undefined,
      body: sticky.body,
    }));
    if (edge) {
      await api.createUserEdge({
        id: edge.id,
        boardId,
        fromPositionId: anchor.position.id,
        toPositionId: position.id,
        forwardLabel: edge.forwardLabel ?? undefined,
        backwardLabel: edge.backwardLabel ?? undefined,
        style: edge.style,
        color: edge.color,
        direction: edge.direction,
      });
    }
  };
  const command: Command = {
    kind: "map",
    label,
    undo: deleting ? restore : erase,
    redo: deleting ? erase : restore,
  };
  return {
    command,
    replay,
    boardId,
    anchor,
    sticky,
    edge,
    position: () => position,
    noticeKey,
  };
}

async function branchDeleteFixture() {
  const entry = await fixture("aiBranchGenerate");
  const snapshot = entry.snapshot!;
  const receipt = await api.deleteAiBranch(snapshot.branch.id);
  const undoLease = api.createMapHistoryWriteLease("undo", receipt);
  const eraseLease = api.createMapHistoryWriteLease("redo", receipt);
  const command: Command = {
    kind: "map",
    label: "Delete branch",
    async undo() {
      await api.restoreAiBranchSnapshot(snapshot, undoLease.acquire());
      undoLease.committed();
    },
    async redo() {
      await guard.deleteAiBranchForHistory(snapshot, eraseLease.acquire());
      eraseLease.committed();
    },
  };
  return { ...entry, snapshot, command, eraseLease, replay: "redo" as const };
}

async function arrangeHistory(entry: {
  command: Command;
  replay: "undo" | "redo";
}) {
  const previous = {
    kind: "map",
    label: "before",
    undo: vi.fn(async () => {}),
    redo: vi.fn(async () => {}),
  } satisfies Command;
  const following = {
    ...previous,
    label: "after",
    undo: vi.fn(async () => {}),
  };
  getHistory().push(previous);
  guard.pushMapDeletionHistory(entry.command);
  const command = getHistory().past.at(-1)!;
  getHistory().push(following);
  await getHistory().undo();
  if (entry.replay === "redo") await getHistory().undo();
  return { previous, following, command };
}

function attachDraft(sticky: MapSticky, options: { fail?: boolean } = {}) {
  const draft = makeDraft(sticky.id, sticky.body);
  draft.setPersist(async (body) => {
    expect(getHistory().isReplaying).toBe(true);
    if (options.fail) throw new Error("disk full");
    await api.updateSticky(sticky.id, { body });
  });
  const unregister = registerDraft({
    id: `sticky:${sticky.id}`,
    scope: { kind: "map-sticky", entityId: sticky.id },
    isDirty: () => draft.dirty,
    flush: () => draft.save(),
  });
  return { draft, unregister };
}

describe.each(modes)("%s", (mode) => {
  it("deletes untouched rows, positions and edges on two successive history cycles", async () => {
    const entry = await fixture(mode);
    await arrangeHistory(entry);
    record.mockClear();
    statements.length = 0;
    await getHistory()[entry.replay]();
    const [branches, stickies, positions, edges, spans] = await boardRows(
      entry.boardId,
    );
    expect(branches).toEqual([]);
    expect(stickies.map((row) => row.id)).toEqual([entry.anchor.sticky.id]);
    expect(positions.map((row) => row.id)).toEqual([entry.anchor.position.id]);
    expect(edges).toEqual([]);
    expect(spans).toEqual([]);
    expect(notice).not.toHaveBeenCalled();
    if (!entry.snapshot) {
      expect(statements.filter((sql) => /^delete/i.test(sql))).toEqual([
        expect.stringMatching(/delete from "map_stickies".*not exists/i),
      ]);
      expect(
        record.mock.calls.map(([event]) => [event.opType, event.entityId]),
      ).toEqual([
        ...(entry.edge ? [["edge.delete", entry.edge.id]] : []),
        ["sticky.delete", entry.sticky.id],
      ]);
    }

    await getHistory()[entry.replay === "undo" ? "redo" : "undo"]();
    expect(await api.getSticky(entry.sticky.id)).toBeDefined();
    expect((await boardRows(entry.boardId))[2].map((row) => row.id)).toContain(
      entry.position().id,
    );
    await getHistory()[entry.replay]();
    expect(await boardRows(entry.boardId)).toEqual([
      branches,
      stickies,
      positions,
      edges,
      spans,
    ]);
    expect(notice).not.toHaveBeenCalled();
  });

  it.each(["title", "body", "edge", "draft"] as const)(
    "retains every row and drops only the refused entry after a %s change",
    async (change) => {
      const entry = await fixture(mode);
      const { previous, following } = await arrangeHistory(entry);
      const body = doc("Author's new text");
      let draft: ReturnType<typeof attachDraft> | undefined;
      if (change === "title")
        await api.updateSticky(entry.sticky.id, {
          title: "Author's new title",
        });
      if (change === "body") await api.updateSticky(entry.sticky.id, { body });
      if (change === "edge")
        await api.createUserEdge({
          boardId: entry.boardId,
          fromPositionId: entry.position().id,
          toPositionId: entry.anchor.position.id,
        });
      if (change === "draft") {
        draft = attachDraft(entry.sticky);
        draft.draft.markDirty(body);
        expect((await api.getSticky(entry.sticky.id))?.body).toBe(
          entry.sticky.body,
        );
      }
      try {
        const before = await boardRows(entry.boardId);
        await getHistory()[entry.replay]();
        const after = await boardRows(entry.boardId);
        if (draft) {
          expect(draft.draft.dirty).toBe(false);
          expect(await api.getSticky(entry.sticky.id)).toMatchObject({
            body,
            previewText: "Author's new text",
          });
          for (const row of before[1]) {
            if (row.id !== entry.sticky.id) continue;
            const saved = after[1].find((sticky) => sticky.id === row.id);
            row.body = body;
            row.preview_text = "Author's new text";
            row.updated_at = saved?.updated_at;
          }
        }
        expect(after).toEqual(before);
        expect(notice).toHaveBeenCalledOnce();
        expect(getHistory().past.map((cmd) => cmd.label)).toEqual([
          previous.label,
        ]);
        expect(getHistory().future.map((cmd) => cmd.label)).toEqual([
          following.label,
        ]);
        await getHistory().undo();
        expect(previous.undo).toHaveBeenCalledOnce();
      } finally {
        draft?.unregister();
      }
    },
  );
});

it.each([
  "branchStickyCreate",
  "aiBranchGenerate",
  "aiBranchBulkDelete",
] as const)(
  "%s preserves a changed label on an otherwise allowed edge",
  async (mode) => {
    const entry = await fixture(mode);
    await arrangeHistory(entry);
    await api.updateUserEdge(entry.edge!.id, {
      backwardLabel: "Author's label",
    });
    const before = await boardRows(entry.boardId);
    await getHistory()[entry.replay]();
    expect(await boardRows(entry.boardId)).toEqual(before);
    expect(notice).toHaveBeenCalledOnce();
  },
);

describe.each(["aiBranchGenerate", "aiBranchBulkDelete"] as const)(
  "%s branch position",
  (mode) => {
    it.each(["incoming", "outgoing"] as const)(
      "keeps every row if a new labeled %s edge would be cascaded",
      async (direction) => {
        const entry = await fixture(mode);
        await arrangeHistory(entry);
        const branchPositionId = entry.snapshot!.branchPosition.id;
        const anchorPositionId = entry.anchor.position.id;
        const [fromPositionId, toPositionId] =
          direction === "incoming"
            ? [anchorPositionId, branchPositionId]
            : [branchPositionId, anchorPositionId];
        await api.createUserEdge({
          boardId: entry.boardId,
          fromPositionId,
          toPositionId,
          forwardLabel: "Author's branch label",
          backwardLabel: "Reverse label",
        });

        const before = await boardRows(entry.boardId);
        await getHistory()[entry.replay]();
        expect(await boardRows(entry.boardId)).toEqual(before);
        expect(notice).toHaveBeenCalledOnce();
      },
    );

    it("erases the branch when all the captured stickies are already gone", async () => {
      const entry = await fixture(mode);
      await arrangeHistory(entry);
      for (const sticky of entry.snapshot!.stickies)
        await api.deleteSticky(sticky.id);
      await getHistory()[entry.replay]();
      const [branches, stickies, positions, edges] = await boardRows(
        entry.boardId,
      );
      expect(branches).toEqual([]);
      expect(stickies.map((row) => row.id)).toEqual([entry.anchor.sticky.id]);
      expect(positions.map((row) => row.id)).toEqual([
        entry.anchor.position.id,
      ]);
      expect(edges).toEqual([]);
      expect(notice).not.toHaveBeenCalled();
    });
  },
);

it.each([
  ["branchStickyCreate", "forwardLabel", "forward_label"],
  ["aiBranchBulkDelete", "backwardLabel", "backward_label"],
  ["aiBranchDelete", "backwardLabel", "backward_label"],
] as const)(
  "%s saves a dirty %s before refusing to delete its edge",
  async (mode, field, column) => {
    const entry =
      mode === "aiBranchDelete"
        ? await branchDeleteFixture()
        : await fixture(mode);
    const { command } = await arrangeHistory(entry);
    const edge =
      mode === "aiBranchBulkDelete"
        ? await api.createUserEdge({
            boardId: entry.boardId,
            fromPositionId: entry.snapshot!.branchPosition.id,
            toPositionId: entry.anchor.position.id,
          })
        : entry.edge!;
    const id = `map-edge-label:user:${edge.id}:${field}`;
    const label = "Unsaved author's label";
    let reference = edge;
    let dirty = true;
    let fail = mode === "aiBranchDelete";
    const flush = vi.fn(async () => {
      expect(getHistory().isReplaying).toBe(true);
      if (fail) throw new Error("disk full");
      reference = await api.updateUserEdge(edge.id, { [field]: label });
      dirty = false;
    });
    const unregister = registerDraft({
      id,
      scope: { kind: "map-edge-label", entityId: id },
      isDirty: () => dirty,
      flush,
    });
    try {
      const before = await boardRows(entry.boardId);
      const edgeRow = before[3].find((row) => row.id === edge.id)!;
      expect(edgeRow[column]).toBe(edge[field]);
      if (fail) {
        const lease = entry.eraseLease!;
        const context = lease.acquire();
        await getHistory().redo();
        expect(getHistory().future[0]).toBe(command);
        expect(command.retainOnVersionConflict).toBe(true);
        expect(dirty).toBe(true);
        expect(await boardRows(entry.boardId)).toEqual(before);
        expect(lease.acquire()).toBe(context);
        fail = false;
        flush.mockClear();
        notice.mockClear();
      }
      await getHistory()[entry.replay]();
      expect(flush).toHaveBeenCalledOnce();
      expect(notice).toHaveBeenCalledOnce();
      expect(getHistory().past).not.toContain(command);
      expect(getHistory().future).not.toContain(command);
      edgeRow[column] = label;
      edgeRow.updated_at = reference.updatedAt;
      expect(await boardRows(entry.boardId)).toEqual(before);
    } finally {
      unregister();
    }
  },
);

it.each(["new label", "new incoming edge", "new outgoing edge"] as const)(
  "branch-only redo keeps every row if there is a %s",
  async (change) => {
    const entry = await branchDeleteFixture();
    const { command } = await arrangeHistory(entry);
    const branchPos = entry.snapshot.branchPosition.id;
    const anchorPos = entry.anchor.position.id;
    if (change === "new label") {
      await api.updateUserEdge(entry.edge!.id, {
        forwardLabel: "Added after undo",
      });
    } else {
      const [fromPositionId, toPositionId] =
        change === "new incoming edge"
          ? [anchorPos, branchPos]
          : [branchPos, anchorPos];
      await api.createUserEdge({
        boardId: entry.boardId,
        fromPositionId,
        toPositionId,
      });
    }
    const before = await boardRows(entry.boardId);
    await getHistory().redo();
    expect(await boardRows(entry.boardId)).toEqual(before);
    expect(getHistory().future).not.toContain(command);
    expect(notice).toHaveBeenCalledExactlyOnceWith(
      "削除を元に戻した後に内容が足されているため、削除をやり直せません。AI Branch を消すには「削除」を使ってください。",
    );
  },
);

it("branch-only redo deletes the same branch on two unchanged cycles", async () => {
  const entry = await branchDeleteFixture();
  const { command } = await arrangeHistory(entry);
  const { snapshot } = entry;
  for (let cycle = 0; cycle < 2; cycle++) {
    if (cycle > 0) await getHistory().undo();
    expect((await boardRows(entry.boardId))[3]).toHaveLength(
      snapshot.edges.length,
    );
    await getHistory().redo();
    const [branches, stickies, positions, edges] = await boardRows(
      entry.boardId,
    );
    expect(branches).toEqual([]);
    expect(stickies.map((row) => row.id)).toEqual(
      [
        entry.anchor.sticky.id,
        ...snapshot.stickies.map((row) => row.id),
      ].sort(),
    );
    expect(stickies.every((row) => row.ai_branch_id === null)).toBe(true);
    expect(positions.some((row) => row.id === snapshot.branchPosition.id)).toBe(
      false,
    );
    expect(edges).toEqual([]);
    expect(getHistory().past.at(-1)).toBe(command);
    expect(notice).not.toHaveBeenCalled();
  }
});

describe.each(["aiBranchGenerate", "aiBranchBulkDelete"] as const)(
  "%s when a draft cannot be saved",
  (mode) => {
    it.each(["unchanged", "changed"] as const)(
      "retries the same history step and then resolves %s content normally",
      async (content) => {
        const entry = await fixture(mode);
        const { previous, following, command } = await arrangeHistory(entry);
        const persistence = { fail: true };
        const draft = attachDraft(entry.sticky, persistence);
        const body =
          content === "unchanged" ? entry.sticky.body : doc("Unsaved edit");
        draft.draft.markDirty(body);
        const lease = entry.eraseLease!;
        const context = lease.acquire();
        const source = entry.replay === "undo" ? "past" : "future";
        const destination = source === "past" ? "future" : "past";
        try {
          const before = await boardRows(entry.boardId);
          await getHistory()[entry.replay]();
          expect(notice).toHaveBeenCalledExactlyOnceWith(
            "下書きを保存できなかったため、履歴の操作を中止しました。",
          );
          expect(draft.draft.dirty).toBe(true);
          expect(await boardRows(entry.boardId)).toEqual(before);
          expect(getHistory()[source]).toContain(command);
          expect(getHistory()[destination]).not.toContain(command);
          expect(command.retainOnVersionConflict).toBe(true);
          expect(lease.acquire()).toBe(context);
          expect(getHistory().past).toContain(previous);
          expect(getHistory().future).toContain(following);

          persistence.fail = false;
          notice.mockClear();
          await getHistory()[entry.replay]();
          expect(draft.draft.dirty).toBe(false);
          expect(command.retainOnVersionConflict).toBe(false);
          expect(getHistory()[source]).not.toContain(command);
          expect(getHistory().past).toContain(previous);
          expect(getHistory().future).toContain(following);
          if (content === "unchanged") {
            expect(getHistory()[destination]).toContain(command);
            expect(await api.getSticky(entry.sticky.id)).toBeUndefined();
            expect(lease.acquire()).not.toBe(context);
            expect(notice).not.toHaveBeenCalled();
          } else {
            expect(getHistory()[destination]).not.toContain(command);
            expect(await api.getSticky(entry.sticky.id)).toMatchObject({
              body,
            });
            expect(notice).toHaveBeenCalledOnce();
          }
        } finally {
          draft.unregister();
        }
      },
    );
  },
);

it("undo accepts the real editor's normalized empty paragraph", async () => {
  const entry = await fixture("stickyCreate");
  const { getStickyEditorExtensions } = await renderer<{
    getStickyEditorExtensions(): NonNullable<
      ConstructorParameters<typeof Editor>[0]
    >["extensions"];
  }>("@/features/editor/extensions");
  const draft = makeDraft(entry.sticky.id, entry.sticky.body);
  draft.setPersist(async (body) => {
    await api.updateSticky(entry.sticky.id, { title: "", body, colorSlot: 3 });
  });
  const editor = new Editor({
    extensions: getStickyEditorExtensions(),
    content: JSON.parse(entry.sticky.body),
    onUpdate: ({ editor }) => draft.markDirty(JSON.stringify(editor.getJSON())),
  });
  try {
    editor.commands.focus("end");
    await vi.waitFor(() => expect(draft.dirty).toBe(true));
    expect(editor.getText()).toBe("");
    const normalized = JSON.stringify(editor.getJSON());
    expect(normalized).not.toBe(entry.sticky.body);
    expect(JSON.parse(normalized)).toMatchObject({
      type: "doc",
      content: [{ type: "paragraph" }],
    });
    await draft.save();
    expect(await api.getSticky(entry.sticky.id)).toMatchObject({
      body: normalized,
    });
  } finally {
    editor.destroy();
  }
  await arrangeHistory(entry);
  await getHistory().undo();
  expect(await api.getSticky(entry.sticky.id)).toBeUndefined();
  expect(notice).not.toHaveBeenCalled();
});

it.each([
  [
    doc("Old body"),
    '{"content":[{"content":[{"text":"Old body","type":"text"}],"type":"paragraph"}],"type":"doc"}',
    true,
  ],
  [
    '{"type":"doc","content":[]}',
    '{"type":"doc","content":[{"type":"paragraph"},{"type":"paragraph"}]}',
    true,
  ],
  [
    '{"type":"doc","content":[]}',
    '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"hardBreak"}]}]}',
    false,
  ],
  [
    '{"type":"doc","content":[]}',
    '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":" "}]}]}',
    false,
  ],
  [
    '{"type":"doc","content":[]}',
    '{"type":"doc","content":[{"type":"image","attrs":{"src":"x"}}]}',
    false,
  ],
  [
    '{"type":"doc","content":[]}',
    '{"type":"doc","content":[{"type":"horizontalRule"}]}',
    false,
  ],
  ["invalid", "invalid ", false],
  ["invalid", "invalid", true],
] as const)(
  "compares body %s with %s (equal: %s)",
  async (before, after, equal) => {
    const { id: boardId } = await api.createBoard(projectId, "Body comparison");
    const { sticky } = await api.createSticky({
      boardId,
      x: 0,
      y: 0,
      body: before,
    });
    await api.updateSticky(sticky.id, { body: after });
    const deletion = guard.deleteStickyForHistory(
      sticky,
      "stickyCreateBlocked",
    );
    if (equal) {
      await deletion;
      expect(await api.getSticky(sticky.id)).toBeUndefined();
    } else {
      await expect(deletion).rejects.toMatchObject({
        historyNoticeHandled: true,
        message: expect.stringContaining("version conflict"),
      });
      expect(await api.getSticky(sticky.id)).toMatchObject({ body: after });
    }
  },
);

it("already absent sticky is a no-op", async () => {
  const entry = await fixture("stickyCreate");
  await api.deleteSticky(entry.sticky.id);
  statements.length = 0;
  record.mockClear();
  await entry.command.undo();
  expect(statements.some((sql) => /^delete/i.test(sql))).toBe(false);
  expect(record).not.toHaveBeenCalled();
});

it.each(["title", "body", "edge", "label"] as const)(
  "sticky DELETE checks a racing %s write in the same statement",
  async (change) => {
    const entry = await fixture("branchStickyCreate");
    await arrangeHistory(entry);
    const before = await boardRows(entry.boardId);
    const edgeId = entry.edge!.id;
    interceptor = async (command, args) => {
      if (
        command === "db_execute" &&
        /^delete from "map_stickies"/i.test(String(args.sql))
      ) {
        interceptor = undefined;
        const write = {
          title: {
            sql: "UPDATE map_stickies SET title = ? WHERE id = ?",
            params: ["Race title", entry.sticky.id],
          },
          body: {
            sql: "UPDATE map_stickies SET body = ? WHERE id = ?",
            params: [doc("Race body"), entry.sticky.id],
          },
          edge: {
            sql: "INSERT INTO map_edges (id, board_id, from_position_id, to_position_id) VALUES (?, ?, ?, ?)",
            params: [
              "racing-edge",
              entry.boardId,
              entry.position().id,
              entry.anchor.position.id,
            ],
          },
          label: {
            sql: "UPDATE map_edges SET forward_label = ? WHERE id = ?",
            params: ["Race label", edgeId],
          },
        }[change];
        ok(await route("db_execute", { ...write, method: "run" }));
      }
      return route(command, args);
    };
    await getHistory().undo();
    expect(interceptor).toBeUndefined();
    expect(notice).toHaveBeenCalledOnce();
    const after = await boardRows(entry.boardId);
    expect(after[1].map((row) => row.id)).toEqual(
      before[1].map((row) => row.id),
    );
    expect(after[2]).toEqual(before[2]);
    expect(after[3]).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: edgeId })]),
    );
    if (change === "edge")
      expect(after[3]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "racing-edge" }),
        ]),
      );
    if (change === "label")
      expect(after[3]).toEqual([
        expect.objectContaining({ forward_label: "Race label" }),
      ]);
    if (change === "title")
      expect(await api.getSticky(entry.sticky.id)).toMatchObject({
        title: "Race title",
      });
    if (change === "body")
      expect(await api.getSticky(entry.sticky.id)).toMatchObject({
        body: doc("Race body"),
      });
  },
);

it.each(["aiBranchGenerate", "aiBranchBulkDelete"] as const)(
  "%s classifies the Native conflict across IPC and keeps the acquired lease local",
  async (mode) => {
    const entry = await fixture(mode);
    const { previous } = await arrangeHistory(entry);
    const snapshot = entry.snapshot!;
    const lease = entry.eraseLease!;
    const original = lease.acquire();
    const before = await boardRows(entry.boardId);
    const newBody = doc("Racing second write");
    interceptor = async (command, args) => {
      if (command !== "map_write_bundle") return route(command, args);
      interceptor = undefined;
      ok(
        await route("db_execute", {
          sql: "UPDATE map_stickies SET body = ? WHERE id = ?",
          params: [newBody, entry.sticky.id],
          method: "run",
        }),
      );
      const envelope = await route(command, args);
      expect(envelope.ok).toBe(false);
      if (envelope.ok) throw new Error("Expected a Native conflict");
      expect(isVersionConflictError(new Error(envelope.error))).toBe(true);
      return envelope;
    };
    await getHistory()[entry.replay]();
    expect(interceptor).toBeUndefined();
    expect(notice).toHaveBeenCalledOnce();
    before[1].find((row) => row.id === entry.sticky.id)!.body = newBody;
    expect(await boardRows(entry.boardId)).toEqual(before);
    expect(lease.acquire()).toBe(original);
    await getHistory().undo();
    expect(previous.undo).toHaveBeenCalledOnce();

    const command = await fixture(mode);
    await arrangeHistory(command);
    await getHistory()[command.replay]();
    expect(await api.getSticky(command.sticky.id)).toBeUndefined();
    expect(await api.getAiBranchSnapshot(snapshot.branch.id)).toEqual(
      expect.objectContaining({ branch: snapshot.branch }),
    );
  },
);

it("IPC refuses missing erase expectations while an explicit deletion still succeeds", async () => {
  const entry = await fixture("aiBranchGenerate");
  await api.updateSticky(entry.sticky.id, { body: doc("Author's edit") });
  const before = await boardRows(entry.boardId);
  await expect(
    api.eraseAiBranchSnapshot(entry.snapshot!, entry.eraseLease!.acquire()),
  ).rejects.toThrow("version conflict");
  expect(await boardRows(entry.boardId)).toEqual(before);
  await api.eraseAiBranchSnapshot(entry.snapshot!);
  expect(await api.getSticky(entry.sticky.id)).toBeUndefined();
});

it.each(["aiBranchGenerate", "aiBranchDelete"] as const)(
  "%s reuses the guarded Native payload when the first reply is lost",
  async (mode) => {
    const entry =
      mode === "aiBranchDelete"
        ? await branchDeleteFixture()
        : await fixture(mode);
    const { command } = await arrangeHistory(entry);
    const lease = entry.eraseLease!;
    const request = lease.acquire();
    const payloads: unknown[] = [];
    const source = entry.replay === "undo" ? "past" : "future";
    const destination = source === "past" ? "future" : "past";
    interceptor = async (name, args) => {
      if (name !== "map_write_bundle") return route(name, args);
      payloads.push(structuredClone(args.payload));
      const reply = await route(name, args);
      if (payloads.length > 1) return reply;
      ok(reply);
      const error = "The caller stopped waiting";
      return {
        ok: false,
        error,
        errorInfo: {
          code: "UNKNOWN",
          message: error,
          retryable: true,
          outcome: "unknown",
        },
      };
    };
    await expect(getHistory()[entry.replay]()).rejects.toMatchObject({
      outcome: "unknown",
    });
    expect((await boardRows(entry.boardId))[0]).toEqual([]);
    expect(getHistory()[source]).toContain(command);
    expect(lease.acquire()).toBe(request);
    await getHistory()[entry.replay]();
    expect(payloads).toHaveLength(2);
    expect(payloads[1]).toEqual(payloads[0]);
    expect(lease.acquire()).not.toBe(request);
    expect(getHistory()[destination]).toContain(command);
    expect(notice).not.toHaveBeenCalled();
  },
);

it("explicit sticky delete still deletes edited content and its connections", async () => {
  const entry = await fixture("branchStickyCreate");
  await api.updateSticky(entry.sticky.id, {
    title: "Edited",
    body: doc("Edited"),
  });
  await api.updateUserEdge(entry.edge!.id, { forwardLabel: "Edited label" });
  await api.deleteSticky(entry.sticky.id);
  const [, stickies, positions, edges] = await boardRows(entry.boardId);
  expect(stickies.map((row) => row.id)).toEqual([entry.anchor.sticky.id]);
  expect(positions.map((row) => row.id)).toEqual([entry.anchor.position.id]);
  expect(edges).toEqual([]);
});

it("an adopted sticky and its new connection survive erasing its former branch", async () => {
  const entry = await fixture("aiBranchGenerate");
  await api.adoptSticky(entry.sticky.id);
  await api.updateSticky(entry.sticky.id, { body: doc("Adopted and edited") });
  const edge = await api.createUserEdge({
    boardId: entry.boardId,
    fromPositionId: entry.anchor.position.id,
    toPositionId: entry.position().id,
  });
  await arrangeHistory(entry);
  await getHistory().undo();
  const [branches, stickies, positions, edges] = await boardRows(entry.boardId);
  expect(branches).toEqual([]);
  expect(stickies).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: entry.sticky.id,
        body: doc("Adopted and edited"),
        ai_branch_id: null,
      }),
    ]),
  );
  expect(stickies).toHaveLength(2);
  expect(positions.map((row) => row.id)).toContain(entry.position().id);
  expect(edges).toEqual([expect.objectContaining({ id: edge.id })]);
  expect(notice).not.toHaveBeenCalled();
});

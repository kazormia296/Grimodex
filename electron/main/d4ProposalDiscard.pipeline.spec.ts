import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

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
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));

const ROOT = path.resolve(__dirname, "..", "..");
const ADDON = path.join(
  ROOT,
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const require = createRequire(import.meta.url);
const { Backend: NativeBackend } = require(ADDON) as {
  Backend: new (appData: string) => NapiBackendLike;
};
const backends: NapiBackendLike[] = [];
const roots: string[] = [];

afterAll(async () => {
  delete (globalThis as Record<string, unknown>).window;
  for (const backend of backends) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Route = (cmd: string, args?: Record<string, unknown>) => Promise<Envelope>;

async function startMain(appData: string): Promise<Route> {
  mocks.handlers.clear();
  const backend = new NativeBackend(appData);
  backends.push(backend);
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
  const handler = mocks.handlers.get(IPC.invoke) as (
    event: unknown,
    cmd: unknown,
    args: unknown,
  ) => Promise<Envelope>;
  const event = {
    sender: { id: 71, isDestroyed: () => false, once: () => undefined },
  };
  return (cmd, args) => handler(event, cmd, args ?? {});
}

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonical(child)]),
    );
  }
  return value;
}

function digest(value: unknown): string {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex")}`;
}

function digestText(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderer(specifier: string): Promise<Record<string, any>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return import(/* @vite-ignore */ specifier) as Promise<Record<string, any>>;
}

const BODY = {
  thread: {
    threadHypothesisId: "plot-thread:1",
    binding: { kind: "create-new" },
    name: "private title",
    description: { kind: "leave" },
    prominence: null,
    core: { kind: "composite", components: [], unifyingConcern: "test" },
  },
  markers: [
    {
      threadHypothesisId: "plot-thread:1",
      documentRef: "D000001",
      phaseType: "turn",
      note: null,
      developmentInferenceIds: ["infer-z", "infer-a"],
      evidenceAnchorIds: ["ev:a"],
      existing: { status: "absent" },
    },
  ],
  blocked: false,
};

async function seedReadableD4Proposal() {
  const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-d4-discard-"));
  roots.push(root);
  const appData = path.join(realpathSync(root), "app-data");
  mkdirSync(appData, { recursive: true });
  const route = await startMain(appData);
  const seeded = ok<{ path: string; projectId: string }>(
    await route("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  );
  ok(await route("open_workspace", { path: seeded.path }));
  const scenes = ok<{
    rows: Array<{ id: string; version: number; updatedAt: string }>;
  }>(
    await route("db_execute", {
      sql: "SELECT id, version, updated_at AS updatedAt FROM tree_nodes WHERE project_id = ? AND node_type = 'scene' AND archived_at IS NULL ORDER BY id LIMIT 1",
      params: [seeded.projectId],
      method: "all",
    }),
  ).rows;
  expect(scenes.length).toBeGreaterThan(0);
  const scene = scenes[0]!;
  const sceneId = scene.id;

  (globalThis as Record<string, unknown>).window = {
    grimodex: {
      invoke: (cmd: string, args?: Record<string, unknown>) => route(cmd, args),
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  };
  const api = await renderer("@/application/narrative-extraction/nativeApi");
  const binding = await api.captureNarrativeExtractionWorkspaceBinding(
    seeded.path,
  );
  const runId = "run-d4-discard";
  const proposalId = "proposal-d4-discard";
  await api.narrativeExtractionCreateRun(
    {
      projectId: seeded.projectId,
      runId,
      surfacePathId: "d4.review",
      scopeJson: { sceneIds: [sceneId] },
      specJson: { domain: "plot-thread" },
      specDigest: "spec",
      snapshotDigest: "snapshot-v1",
      tasks: [{ taskId: "task-r", taskKind: "d4.review.plot-thread" }],
    },
    binding,
  );
  const sourceKey = `project:scene:${sceneId}`;
  const revisionToken = `v${scene.version}@${scene.updatedAt}`;
  const quote = "private quote";
  const readSet = [
    {
      sourceKind: "scene-body",
      inputRef: sourceKey,
      kind: "snapshot-document",
      revisionToken,
    },
  ];
  const reconciliationEnvelope = {
    schemaVersion: 1,
    runId,
    taskId: "task-r",
    reconcilerId: "grimodex.extraction",
    reconcilerVersion: "1",
    proposalSchemaId: "narrative.plot-thread.review",
    proposalSchemaVersion: "1",
    sourceBasis: [{ sourceKind: "scene-body", sourceKey, revisionToken }],
    readSet,
    evidenceSet: [
      {
        sourceKey,
        revisionToken,
        documentRef: "D000001",
        evidenceRef: "ev:a",
        quote,
        quoteDigest: digestText(quote),
      },
    ],
    changeKind: "add",
    readSetDigest: digest(readSet),
  };
  await api.narrativeExtractionSaveProposalSet(
    {
      runId,
      projectId: seeded.projectId,
      proposalSetId: "set-d4-discard",
      setKind: "d4.plot-thread.review@1",
      proposals: [
        {
          proposalId,
          proposalKey: "key-d4-discard",
          kind: "plot.thread.review",
          payloadJson: BODY,
          reconciliationEnvelope,
        },
      ],
    },
    binding,
  );
  return { route, api, seeded, runId, proposalId };
}

describe("D4 discard crosses the real Main and Native boundary", () => {
  it("discards one unreadable proposal and removes it from the same review bundle", async () => {
    const { api, seeded, runId, proposalId } = await seedReadableD4Proposal();
    const before = await api.narrativeExtractionGetRunReviewBundle({
      projectId: seeded.projectId,
      runId,
    });
    expect(before.proposals).toHaveLength(1);
    const revisionId = before.proposals[0].currentRevisionId;
    const db = await openSqliteInChildProcess(
      path.join(seeded.path, "grimodex.db"),
    );
    try {
      await db.exec(
        "DROP TRIGGER narrative_revision_envelope_immutable_update",
      );
      await db
        .prepare(
          "UPDATE narrative_proposal_revisions SET reconciliation_envelope_json = '{broken' WHERE id = ?",
        )
        .run(revisionId);
    } finally {
      await db.exec(`CREATE TRIGGER narrative_revision_envelope_immutable_update
        BEFORE UPDATE ON narrative_proposal_revisions
        WHEN OLD.origin_kind IS NOT NEW.origin_kind
          OR OLD.reconciliation_envelope_json IS NOT NEW.reconciliation_envelope_json
          OR OLD.reconciliation_envelope_digest IS NOT NEW.reconciliation_envelope_digest
        BEGIN SELECT RAISE(ABORT, 'NEX_REVISION_ENVELOPE_IMMUTABLE'); END;`);
      await db.close();
    }
    const unreadable = await api.narrativeExtractionGetRunReviewBundle({
      projectId: seeded.projectId,
      runId,
    });
    expect(unreadable.unreadable).toHaveLength(1);
    expect(unreadable.unreadable[0].proposalId).toBe(proposalId);

    const discarded = await api.narrativeExtractionDiscardUnreadableD4Proposal(
      seeded.projectId,
      proposalId,
    );
    expect(discarded).toEqual({
      proposalId,
      code: "NEX_D4_UNREADABLE_ENVELOPE_BROKEN",
    });
    const after = await api.narrativeExtractionGetRunReviewBundle({
      projectId: seeded.projectId,
      runId,
    });
    expect(after.proposals).toEqual([]);
    expect(after.unreadable).toEqual([]);
  });

  it("refuses to discard a readable D4 proposal and keeps it", async () => {
    const { api, seeded, runId, proposalId } = await seedReadableD4Proposal();
    await expect(
      api.narrativeExtractionDiscardUnreadableD4Proposal(
        seeded.projectId,
        proposalId,
      ),
    ).rejects.toThrow("NEX_D4_DISCARD_NOT_UNREADABLE");
    const bundle = await api.narrativeExtractionGetRunReviewBundle({
      projectId: seeded.projectId,
      runId,
    });
    expect(bundle.proposals).toHaveLength(1);
    expect(bundle.proposals[0].proposalId).toBe(proposalId);
  });

  it("refuses to discard an unknown proposal id", async () => {
    const { api, seeded, runId, proposalId } = await seedReadableD4Proposal();
    await expect(
      api.narrativeExtractionDiscardUnreadableD4Proposal(
        seeded.projectId,
        "proposal-missing",
      ),
    ).rejects.toThrow("NEX_D4_DISCARD_TARGET_INVALID");
    const bundle = await api.narrativeExtractionGetRunReviewBundle({
      projectId: seeded.projectId,
      runId,
    });
    expect(
      bundle.proposals.map((item: { proposalId: string }) => item.proposalId),
    ).toEqual([proposalId]);
  });

  it("refuses to discard a proposal under a different project id", async () => {
    const { api, proposalId } = await seedReadableD4Proposal();
    await expect(
      api.narrativeExtractionDiscardUnreadableD4Proposal(
        "project-not-the-owner",
        proposalId,
      ),
    ).rejects.toThrow("NEX_D4_DISCARD_TARGET_INVALID");
  });

  it("refuses to discard a proposal that has already been applied", async () => {
    const { api, seeded, runId, proposalId } = await seedReadableD4Proposal();
    const db = await openSqliteInChildProcess(
      path.join(seeded.path, "grimodex.db"),
    );
    try {
      await db
        .prepare(
          "INSERT INTO narrative_proposal_applications (id, commit_id, proposal_id, revision_id, applied_entity_kind, applied_entity_id, created_at, application_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "application-d4-discard",
          "commit-d4-discard",
          proposalId,
          "revision-d4-discard",
          "foreshadow",
          "foreshadow-d4-discard",
          "2026-12-27T00:00:00Z",
          "normal",
        );
    } finally {
      await db.close();
    }
    await expect(
      api.narrativeExtractionDiscardUnreadableD4Proposal(
        seeded.projectId,
        proposalId,
      ),
    ).rejects.toThrow("NEX_D4_DISCARD_APPLIED");
    const bundle = await api.narrativeExtractionGetRunReviewBundle({
      projectId: seeded.projectId,
      runId,
    });
    expect(
      bundle.proposals.map((item: { proposalId: string }) => item.proposalId),
    ).toEqual([proposalId]);
  });
});

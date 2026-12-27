// NIR-1 DA-1 ST3 (K3/2 Positive (1) の表示、Negative (2)(3)(18)〜(22)):
// own-data-read を、実 router + 実 gate + 実 Native を通して固定する。
//
// 開放（D2A_OWN_DATA_READ_OPEN と grimodex-db の PROFILE_EGRESS_READ_OPEN_ENABLED）
// の状態で期待値を選ぶ。
//   - 開いている（現在。DR-DA1-35 の開放 commit で true にした）: restricted で
//     unrestricted と同じ内容が返り、各 command の呼出しの前後で保存データの
//     digest は変わらず、credential は返らず、DML / closed の表 / 台帳にない
//     書込みは拒否される。
//   - 閉じている（定数を false に戻した場合の分岐）: restricted の own-data-read は
//     plaintext-publication と同じく invoke の時点で拒否され、Native も
//     read-open の読取を拒否する。
//
// 実 Native の addon が要るので `vitest.electron-native.config.ts` だけが拾う。
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";
import {
  NATIVE_CLOSED_TABLES,
  NATIVE_READ_OPEN_COLUMNS,
  NATIVE_READ_OPEN_TABLES,
} from "./d2aSqlPolicyFixture.js";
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
type NativeBackendInstance = NapiBackendLike;
const { Backend: NativeBackend } = require(ADDON) as {
  Backend: new (appData: string) => NativeBackendInstance;
};
/** Every Backend a test makes, so afterAll can prove Closed before deleting. */
const backends: NativeBackendInstance[] = [];
/**
 * Backends standing for a process that has exited: a later Backend in this
 * test process opened the same workspace. The maintenance path fence is
 * process-wide and a shut-down Backend keeps its exclusive fence until the
 * fixture is deleted, so shutting down both would leave the second one waiting
 * forever (a real Main has one Backend). The later Backend's shutdown fences
 * the shared path and waits for any worker on it, including this one's.
 */
const exited = new Set<NativeBackendInstance>();
function newBackend(appData: string): NativeBackendInstance {
  const backend = new NativeBackend(appData);
  backends.push(backend);
  return backend;
}

/**
 * `open_workspace` spawns the detached workspace maintenance worker (auto
 * backup: `backups/*.db.gz.sqlite.tmp` -> `*.db.gz`). Deleting the root while
 * it still writes fails with ENOTEMPTY (seen on hosted CI), so join it through
 * the Native lifecycle shutdown, the same as the native node tests.
 */
async function closeBackends(): Promise<void> {
  for (const backend of backends) {
    if (exited.has(backend)) continue;
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
}

const MARKER = "D2A_EGRESS_DENIED:";
const OWN_VERSIONED_SCENE = "own-versioned-scene";
const OWN_RUN_ID = "own-run";
const OWN_SNAPSHOT_ID = "own-snapshot";
const OWN_APPLIED_RUN_ID = "own-applied-run";
const OWN_APPLIED_EVENT_ID = "own-applied-event";
/** A credential that exists in the profile; no read may return it. */
const CREDENTIAL_SENTINEL = "sk-d2a-own-data-read-CREDENTIAL-SENTINEL";
const roots: string[] = [];
afterAll(async () => {
  await closeBackends();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Rig {
  route: (
    cmd: string,
    args?: Record<string, unknown>,
    senderId?: number,
  ) => Promise<Envelope>;
  gate: Awaited<
    ReturnType<(typeof import("./profileEgress.js"))["createProfileEgressGate"]>
  >;
  open: boolean;
  /**
   * The activation through Main's product path (DA-2): the entry is opened
   * the way the journey seam opens it, then preview → approved dialog →
   * issue → consume → stages 2 to 7. Resolves when `activated`.
   */
  activate: () => Promise<void>;
  nativeDbExecute: NapiBackendLike["dbExecute"];
  /** Straight into Native, for reading back what a route wrote. */
  nativeForeshadowAnchors: (sceneId: string) => Promise<string>;
  /** This process exits; a later start on the same workspace replaces it. */
  exit: () => void;
}

/** A fresh module graph + router on `appData`, as a Main process would start. */
async function startMain(
  appData: string,
  options: {
    /** Delay the Native activation until released (an activation in flight). */
    holdActivation?: Promise<void>;
    /** Hide the profile-egress startup surface: an unavailable gate. */
    unavailable?: boolean;
  } = {},
): Promise<Rig> {
  vi.resetModules();
  mocks.handlers.clear();
  const backend = newBackend(appData);
  const proxied = new Proxy(backend, {
    get(target, property) {
      if (options.unavailable && property === "initializeProfileEgress") {
        return undefined;
      }
      if (options.holdActivation && property === "profileActivationCommit") {
        return async () => {
          await options.holdActivation;
          return target.profileActivationCommit!();
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const { createProfileEgressGate, D2A_OWN_DATA_READ_OPEN } =
    await import("./profileEgress.js");
  // The same module graph as the gate (the consumed token is per module).
  const { activateThroughMain } =
    await import("./profileActivation.test.support.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { IPC } = await import("../shared/ipcContract.js");

  const gate = await createProfileEgressGate(proxied as NapiBackendLike);
  registerEventBus(proxied as NapiBackendLike, undefined, gate);
  registerIpcRouter(
    proxied as NapiBackendLike,
    {} as never,
    {
      resolveApiKeyForRequest: () => CREDENTIAL_SENTINEL,
      getApiKeyForRequest: () => CREDENTIAL_SENTINEL,
    } as never,
    undefined,
    { active: false },
    gate,
  );
  const handler = mocks.handlers.get(IPC.invoke) as (
    event: unknown,
    cmd: unknown,
    args: unknown,
  ) => Promise<Envelope>;
  const sender = (id: number) => ({
    sender: { id, isDestroyed: () => false, once: () => undefined },
  });
  return {
    gate,
    open: D2A_OWN_DATA_READ_OPEN,
    activate: async () => {
      const result = await activateThroughMain(
        proxied as NapiBackendLike,
        gate,
      );
      expect(result).toEqual({ status: "activated" });
    },
    route: (cmd, args, senderId = 7) =>
      handler(sender(senderId), cmd, args ?? {}),
    nativeDbExecute: backend.dbExecute.bind(backend),
    nativeForeshadowAnchors: (sceneId) =>
      backend.foreshadowLoadAnchorsForScene(sceneId) as Promise<string>,
    exit: () => {
      exited.add(backend);
    },
  };
}

function newAppData(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-own-data-read-"));
  roots.push(root);
  const appData = path.join(root, "app-data");
  mkdirSync(appData, { recursive: true });
  // A credential in the profile's AI settings, to prove no read returns it.
  writeFileSync(
    path.join(appData, "ai-settings.json"),
    JSON.stringify({
      provider: "openai-compatible",
      model: "mock-model",
      openaiCompatibleEndpoints: [
        {
          id: "test",
          baseUrl: "http://127.0.0.1:9",
          apiKey: CREDENTIAL_SENTINEL,
          headers: { Authorization: `Bearer ${CREDENTIAL_SENTINEL}` },
        },
      ],
      activeOpenaiCompatibleEndpointId: "test",
    }),
  );
  return appData;
}

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

function failureOf(envelope: Envelope): string {
  expect(envelope.ok).toBe(false);
  return envelope.ok ? "" : envelope.error;
}

interface Workspace {
  path: string;
  projectId: string;
  /** An extraction run saved while unrestricted (review / inbox reads). */
  runId: string;
  /** A project snapshot created while unrestricted (restore-context read). */
  snapshotId: string;
  /** A codex entry of the sample workspace (the state history list reads it). */
  codexEntryId: string;
}

/** SHA-256 of the sorted-key, compact JSON: the digest the native side takes of a read set. */
function canonicalDigest(value: unknown): string {
  const sorted = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sorted);
    if (item === null || typeof item !== "object") return item;
    const record = item as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, sorted(record[key])]),
    );
  };
  return createHash("sha256")
    .update(JSON.stringify(sorted(value)))
    .digest("hex");
}

/**
 * 年表の出来事を 1 件、取り込みの経路で作る（実行・提案・承認・準備・適用）。
 * 制限中と開いた時の比較を見る試験だけが使う。
 */
async function applyChronicleEvent(
  rig: Rig,
  workspacePath: string,
  projectId: string,
): Promise<void> {
  const binding = ok<Record<string, unknown>>(
    await rig.route("narrative_extraction_capture_workspace_binding", {
      expectedWorkspacePath: workspacePath,
    }),
  );
  const policy = ok<{ version: number }>(
    await rig.route("narrative_runtime_policy_get", {}),
  );
  ok(
    await rig.route("narrative_runtime_policy_set", {
      payload: {
        expectedVersion: policy.version,
        runtimeMode: "manual-apply",
        maintenanceEnabled: false,
        genericImportEnabled: false,
        backgroundAiEnabled: false,
      },
    }),
  );
  const runId = OWN_APPLIED_RUN_ID;
  const key = `snapshot:${runId}`;
  const reads = [
    { inputRef: key, kind: "snapshot-document", revisionToken: "v1" },
  ];
  const operation = {
    eventId: OWN_APPLIED_EVENT_ID,
    title: "灯台の灯が消えた夜",
    placement: { mode: "append-tail" },
    startTime: 3,
    startGranularity: "day",
    precision: "exact",
    participants: [],
    evidenceSceneLinks: [],
  };
  ok(
    await rig.route("narrative_extraction_create_run", {
      payload: {
        runId,
        projectId,
        surfacePathId: "chronicle.extract",
        scopeJson: {},
        specJson: { domain: "chronicle" },
        specDigest: "spec",
        snapshotDigest: "v1",
        tasks: [{ taskId: "task-applied", taskKind: "extract_window" }],
      },
      workspaceBinding: binding,
    }),
  );
  const saved = ok<{
    proposals: Array<{ proposalId: string; revisionId: string }>;
  }>(
    await rig.route("narrative_extraction_save_proposal_set", {
      payload: {
        runId,
        projectId,
        proposalSetId: "own-applied-set",
        setKind: "chronicle.extract.review@1",
        proposals: [
          {
            proposalId: "own-applied-proposal",
            proposalKey: "own-applied-proposal",
            kind: "chronicle.event.create",
            payloadJson: operation,
            reconciliationEnvelope: {
              schemaVersion: 1,
              runId,
              taskId: "task-applied",
              reconcilerId: "test.record",
              reconcilerVersion: "1.0.0",
              proposalSchemaId: "narrative.test",
              proposalSchemaVersion: "1",
              sourceBasis: [
                {
                  sourceKind: "snapshot-document",
                  sourceKey: key,
                  revisionToken: "v1",
                },
              ],
              evidenceSet: [],
              readSet: reads,
              readSetDigest: `sha256:${canonicalDigest(reads)}`,
              changeKind: "add",
            },
          },
        ],
      },
      workspaceBinding: binding,
    }),
  );
  const proposal = saved.proposals[0];
  if (!proposal) throw new Error("the saved proposal set has no proposal");
  const applied = {
    proposalId: proposal.proposalId,
    revisionId: proposal.revisionId,
  };
  ok(
    await rig.route("narrative_extraction_append_human_decision", {
      payload: { runId, projectId, ...applied, decision: "approved" },
    }),
  );
  const tail = ok<{ rows: Array<{ tail: string | null }> }>(
    await rig.route("db_execute", {
      sql: "SELECT max(ordinal) AS tail FROM events",
      params: [],
      method: "all",
    }),
  ).rows[0]?.tail;
  const prepared = ok<{ preparedCommitId: string; version: number }>(
    await rig.route("narrative_extraction_prepare_commit", {
      payload: {
        runId,
        projectId,
        proposalSetId: "own-applied-set",
        requestId: runId,
        sessionId: "session",
        surface: "narrative-extraction",
        planDigest: "ignored",
        expectedTailOrdinal: tail ?? null,
        operations: [
          { kind: "chronicle.event.create", payload: operation, ...applied },
        ],
        applications: [applied],
      },
    }),
  );
  const done = ok<{ status: string }>(
    await rig.route("narrative_extraction_apply_commit", {
      payload: {
        projectId,
        requestId: runId,
        sessionId: "session",
        preparedCommitId: prepared.preparedCommitId,
        expectedVersion: prepared.version,
      },
    }),
  );
  expect(done.status, "the approved proposal is applied").toBe("applied");
}

/** Sample workspace, visible/hidden relation fixtures, and a chat session. */
async function seedWorkspace(rig: Rig): Promise<Workspace> {
  const seeded = ok<{ path: string; projectId: string }>(
    await rig.route("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  );
  ok(await rig.route("open_workspace", { path: seeded.path }));
  // 作品の codex の項目（状態の履歴の一覧が読む項目）。サンプル作品は履歴を持たない。
  const entries = ok<{ rows: Array<{ id: unknown }> }>(
    await rig.route("db_execute", {
      sql: "SELECT id FROM codex_entries WHERE project_id = ? ORDER BY id LIMIT 1",
      params: [seeded.projectId],
      method: "all",
    }),
  );
  const codexEntryId = entries.rows[0]?.id;
  if (typeof codexEntryId !== "string") {
    throw new Error(
      `the sample workspace has no codex entry id: ${JSON.stringify(codexEntryId)}`,
    );
  }
  const run = (sql: string, params: unknown[]) =>
    rig.route("db_execute", { sql, params, method: "run" });
  const writerContext = (writesAuthorityProtectedField = false) => ({
    requestId: randomUUID(),
    sessionId: "pubg-graph-bulk-read-pipeline",
    eventUid: randomUUID(),
    origin: "human",
    authorityRoute: "human-direct",
    caller: "human-ui",
    controls: [
      "runtime-policy",
      "actor-context",
      "typed-writer",
      "occ",
      "change-event",
      "change-feed",
      ...(writesAuthorityProtectedField ? ["field-authority"] : []),
    ],
    provenance: null,
    writesAuthorityProtectedField,
    originalTransactionId: null,
    undoJournalId: null,
  });
  const createEntry = async (
    entryId: string,
    name: string,
    contextMode: string,
  ) => {
    ok(
      await rig.route("codex_create", {
        payload: {
          ...writerContext(),
          projectId: seeded.projectId,
          entryId,
          typeSlug: "character",
          name,
          surface: "manual",
          authorshipSpans: [],
          canonicalPayload: { type: "character", name, parentId: null },
        },
      }),
    );
    const version = ok<{ rows: Array<{ version: number }> }>(
      await rig.route("db_execute", {
        sql: "SELECT version FROM codex_entries WHERE project_id=? AND id=?",
        params: [seeded.projectId, entryId],
        method: "all",
      }),
    ).rows[0]!.version;
    ok(
      await rig.route("codex_update", {
        payload: {
          ...writerContext(true),
          projectId: seeded.projectId,
          entryId,
          baseVersion: version,
          contextMode,
        },
      }),
    );
  };
  for (const [id, name, contextMode] of [
    ["bulk-visible-a", "Visible A", "always"],
    ["bulk-visible-b", "Visible B", "always"],
    ["bulk-hidden", "Hidden endpoint", "hidden"],
  ]) {
    await createEntry(id, name, contextMode);
  }
  for (const [id, toId] of [
    ["bulk-visible-relation", "bulk-visible-b"],
    ["bulk-hidden-relation", "bulk-hidden"],
  ]) {
    ok(
      await rig.route("codex_mutate", {
        payload: {
          ...writerContext(),
          projectId: seeded.projectId,
          operation: "relation.create",
          surface: "manual",
          relationId: id,
          fromCodexId: "bulk-visible-a",
          toCodexId: toId,
          relationType: "custom",
          directionality: "directed",
          label: "related",
          inverseLabel: null,
        },
      }),
    );
  }
  ok(
    await run("INSERT INTO chat_sessions(id, project_id) VALUES (?, ?)", [
      "own-session",
      seeded.projectId,
    ]),
  );
  for (const [id, role, content] of [
    ["own-m1", "user", "第一章の続きを書きたい"],
    ["own-m2", "assistant", "了解しました。灯台の場面から始めましょう"],
  ]) {
    ok(
      await run(
        "INSERT INTO chat_messages(id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)",
        [id, "own-session", role, content, "2026-10-18T00:00:00.000Z"],
      ),
    );
  }
  // 版の過去の本文（content_versions）。
  for (const [versionNumber, content] of [
    [1, "灯台の灯はまだ点いていた。"],
    [2, "灯台の灯が消えた夜。"],
  ] as const) {
    ok(
      await run(
        "INSERT INTO content_versions(id, entity_type, entity_id, content, version_number, snapshot_type, created_at) VALUES (?, 'scene', ?, ?, ?, 'manual', ?)",
        [
          `own-version-${versionNumber}`,
          OWN_VERSIONED_SCENE,
          content,
          versionNumber,
          "2026-10-18T00:00:00.000Z",
        ],
      ),
    );
  }
  // 抽出の run と proposal set（review bundle、resumable runs、inbox の読取用）。
  const binding = ok<Record<string, unknown>>(
    await rig.route("narrative_extraction_capture_workspace_binding", {
      expectedWorkspacePath: seeded.path,
    }),
  );
  const runRef = {
    runId: OWN_RUN_ID,
    projectId: seeded.projectId,
    surfacePathId: "chronicle.extract",
  };
  ok(
    await rig.route("narrative_extraction_create_run", {
      payload: {
        ...runRef,
        scopeJson: {},
        specJson: { kind: "legacy-review-test@1" },
        specDigest: "sha256:test-spec",
        tasks: [],
      },
      workspaceBinding: binding,
    }),
  );
  ok(
    await rig.route("narrative_extraction_save_proposal_set", {
      payload: {
        runId: OWN_RUN_ID,
        projectId: seeded.projectId,
        proposalSetId: "own-set",
        setKind: "chronicle.extract.review@1",
        proposals: [
          {
            proposalId: "own-proposal",
            proposalKey: "proposal:key",
            kind: "chronicle.create-event@1",
            payloadJson: {},
          },
        ],
      },
      workspaceBinding: binding,
    }),
  );
  // snapshot（restore 文脈の読取用）。
  ok(
    await rig.route("project_snapshot_create", {
      payload: {
        projectId: seeded.projectId,
        snapshotId: OWN_SNAPSHOT_ID,
        name: "own snapshot",
        description: null,
        createdAt: "2026-10-18T00:00:00.000Z",
        treeRows: [],
        codexRows: [],
        snippetRows: [],
        versionIds: [],
      },
    }),
  );
  return {
    path: seeded.path,
    projectId: seeded.projectId,
    runId: OWN_RUN_ID,
    snapshotId: OWN_SNAPSHOT_ID,
    codexEntryId,
  };
}

interface ReadCall {
  name: string;
  cmd: string;
  args: Record<string, unknown>;
  /**
   * The command needs a resource this test environment may lack (the
   * embedding model of `semantic_search`). Its unrestricted error is then the
   * baseline: restricted must produce the identical outcome, never
   * D2A_EGRESS_DENIED, and the stored data must still be unchanged.
   */
  unavailableIsBaseline?: boolean;
  /**
   * The typed error this read must return, in every profile: exactly this
   * string, never a value. Any other outcome fails the row, so a native binding
   * without the command (its version-skew error) cannot pass as the same error.
   * Not combined with the flag above.
   */
  expectError?: string;
  /**
   * The exact value this read must return, in every profile. It pins a success
   * (here: the empty page of a codex entry without history), so a missing
   * method or another page fails the row.
   */
  expectValue?: unknown;
}

/** What a read returned: its value, or (when expected) its typed error. */
function readOutcome(call: ReadCall, envelope: Envelope): unknown {
  if (call.expectError !== undefined) {
    // A value where the typed error belongs fails the row, however right it looks.
    if (envelope.ok) {
      throw new Error(
        `${call.name}: expected ${call.expectError}, got a value`,
      );
    }
    if (
      envelope.error.includes(MARKER) ||
      envelope.error !== call.expectError
    ) {
      throw new Error(
        `${call.name}: expected ${call.expectError}, got: ${envelope.error}`,
      );
    }
    return { typedError: call.expectError };
  }
  if (envelope.ok) {
    if (call.expectValue !== undefined) {
      expect(envelope.value, call.name).toEqual(call.expectValue);
    }
    return envelope.value;
  }
  if (call.unavailableIsBaseline && !envelope.error.includes(MARKER)) {
    return { unavailable: envelope.error };
  }
  return ok(envelope);
}

/** Representative own-data-read calls (typed commands and generic SQL). */
function readCalls(ws: Workspace): ReadCall[] {
  const sql = (name: string, query: string, params: unknown[] = []) => ({
    name,
    cmd: "db_execute",
    args: { sql: query, params, method: "all" },
  });
  return [
    sql(
      "chat history",
      "SELECT id, role, content FROM chat_messages WHERE session_id = ? ORDER BY id",
      ["own-session"],
    ),
    sql(
      "chat sessions",
      "SELECT id, project_id FROM chat_sessions ORDER BY id",
    ),
    sql(
      "chat join",
      "SELECT s.id, count(m.id) AS n FROM chat_sessions s JOIN chat_messages m ON m.session_id = s.id GROUP BY s.id",
    ),
    sql(
      "WITH over chat",
      "WITH m AS (SELECT content FROM chat_messages) SELECT count(*) AS n FROM m",
    ),
    sql(
      "change feed payload",
      "SELECT sequence, payload FROM change_events ORDER BY sequence LIMIT 5",
    ),
    {
      name: "batch of reads",
      cmd: "db_execute_batch",
      args: {
        statements: [
          {
            sql: "SELECT count(*) AS n FROM chat_sessions",
            params: [],
            method: "all",
          },
          {
            sql: "SELECT count(*) AS n FROM chat_messages",
            params: [],
            method: "all",
          },
        ],
      },
    },
    {
      name: "lint dictionary",
      cmd: "lint_term_dictionary_list",
      args: { projectId: ws.projectId },
    },
    {
      name: "lint ignore",
      cmd: "lint_ignore_list",
      args: { projectId: ws.projectId },
    },
    { name: "trash", cmd: "trash_bin_list", args: { projectId: ws.projectId } },
    {
      name: "foreshadows",
      cmd: "foreshadow_list_with_labels",
      args: { projectId: ws.projectId },
    },
    {
      name: "plot threads",
      cmd: "plot_thread_list",
      args: { projectId: ws.projectId },
    },
    {
      name: "post-effect runs",
      cmd: "list_post_effect_runs",
      args: { projectId: ws.projectId },
    },
    {
      name: "annotations",
      cmd: "list_annotations_for_project",
      args: { projectId: ws.projectId },
    },
    {
      name: "scene lens",
      cmd: "list_scene_lens_for_project",
      args: { projectId: ws.projectId },
    },
    {
      name: "full-text search",
      cmd: "fts_search",
      args: { projectId: ws.projectId, query: "灯台", scope: "all", limit: 5 },
    },
    {
      name: "codex highlight",
      cmd: "codex_match_text",
      args: { text: "灯台の場面", excludeEntryIds: [], matcherKey: "m1" },
    },
    {
      // 履歴の一覧（DR-M3-68）。作品の実在の項目は、サンプル作品が履歴を持たないので
      // 空の頁が成功として返る（値を完全一致で固定）。旧 .node（method が無い）では
      // ok() が落ちて、この行が落ちる（旗で通さない）。
      name: "state history list (existing entry, no history)",
      cmd: "codex_state_history_list",
      args: {
        projectId: ws.projectId,
        entryId: ws.codexEntryId,
        includeDeleted: false,
        limit: 10,
        cursor: null,
      },
      expectValue: { items: [], nextCursor: null },
    },
    {
      // 存在しない entryId なので、項目の所属の検査で EntryNotFound。
      // 既存の項目で履歴が無ければ空の頁（上の行）。旧 .node では別の error になり、
      // この行が落ちる（旗で通さない）。
      name: "state history list (missing entry)",
      cmd: "codex_state_history_list",
      args: {
        projectId: ws.projectId,
        entryId: "no-such-entry",
        includeDeleted: false,
        limit: 10,
        cursor: null,
      },
      expectError: "EntryNotFound",
    },
    {
      // 年表の出来事の取り込み記録と今の出来事の比較（DR-SRA1-S6-9）。作者本人の作品内の読み取り。
      // 取り込み記録の無い出来事は null が返る。制限中も開いた時と同じ値で、書込みは起きない。
      name: "chronicle record comparison (no applied record)",
      cmd: "chronicle_event_record_comparison",
      args: { projectId: ws.projectId, eventId: "no-such-event" },
      expectValue: null,
    },
    {
      // 取り込みの経路で作った出来事の比較。基準の値が非 null であることを別に確かめる。
      name: "chronicle record comparison (applied record)",
      cmd: "chronicle_event_record_comparison",
      args: { projectId: ws.projectId, eventId: OWN_APPLIED_EVENT_ID },
    },
    {
      name: "relation extraction record IDs (no applied record)",
      cmd: "codex_relation_extraction_record_ids",
      args: { projectId: ws.projectId },
      expectValue: [],
    },
    {
      // 年表の AI 抽出の一覧（監査 ZIP 用）。この spec の取り込みの run は executionMode を持たず、
      // サンプル作品の出来事は取り込み記録が無いので、空の一覧が成功として返る。
      name: "chronicle AI event list (no AI run)",
      cmd: "chronicle_ai_event_list",
      args: { projectId: ws.projectId },
      expectValue: [],
    },
    {
      name: "author declaration counts",
      cmd: "author_declaration_summary",
      args: { projectId: ws.projectId },
      expectValue: {
        notHandMade: 1,
        // サンプル作品の 8 件の出来事は作成記録がなく、手作成かどうかを判定できない。
        undeterminable: 8,
        notCounted: 0,
        fieldsUndeterminable: 0,
        matchedConfirmed: 0,
        matchedNotConfirmed: 0,
        textSame: 0,
        titleOnlyDiffers: 0,
        noteOnlyDiffers: 0,
        titleAndNoteDiffer: 0,
        textNotComparable: 0,
        titleCompared: 0,
        noteCompared: 0,
        candidatePending: 0,
        notComparable: 0,
        notComparableByReason: {
          sceneNotInScope: 0,
          runNotCompleted: 0,
          sceneNotInSnapshot: 0,
          bodyVersionMismatch: 0,
          unknown: 0,
          noBoundScene: 0,
        },
        declarationOnly: 0,
      },
    },
    {
      // 構造の健全性の一覧（DR-M3-70）。作者本人の作品内の読み取り。制限中も開いた時と同じ値が返り、
      // 書込みは起きない。
      name: "structure health list",
      cmd: "narrative_structure_health_list",
      args: { payload: { projectId: ws.projectId, limit: 50 } },
    },
    {
      // 存在しない注意の詳細は null（DR-M3-70）。制限中も同じ値が返る。
      name: "structure health detail (missing finding)",
      cmd: "narrative_structure_health_detail",
      args: {
        payload: { projectId: ws.projectId, findingId: "0".repeat(64) },
      },
      expectValue: null,
    },
    {
      name: "audit verify",
      cmd: "ai_audit_verify",
      args: { expectedWorkspacePath: ws.path, projectId: ws.projectId },
    },
    // 開放の commit の完了条件（da1-decisions.md の P3）: 版の過去の本文、
    // 意味検索、抽出の review／maintenance inbox、snapshot の復元の文脈。
    sql(
      "version history body (content_versions)",
      "SELECT version_number, snapshot_type, content FROM content_versions WHERE entity_type = 'scene' AND entity_id = ? ORDER BY version_number",
      [OWN_VERSIONED_SCENE],
    ),
    {
      name: "semantic search",
      cmd: "semantic_search",
      args: {
        expectedWorkspacePath: ws.path,
        projectId: ws.projectId,
        query: "灯台",
        limit: 5,
      },
      unavailableIsBaseline: true,
    },
    {
      name: "extraction run",
      cmd: "narrative_extraction_get_run",
      args: { payload: { runId: ws.runId, projectId: ws.projectId } },
    },
    {
      name: "extraction run review bundle",
      cmd: "narrative_extraction_get_run_review_bundle",
      args: { payload: { runId: ws.runId, projectId: ws.projectId } },
    },
    {
      name: "extraction resumable runs",
      cmd: "narrative_extraction_list_resumable_runs",
      args: { payload: { projectId: ws.projectId } },
    },
    {
      name: "extraction commit status",
      cmd: "narrative_extraction_get_commit_status",
      args: { payload: { projectId: ws.projectId, requestId: "own-request" } },
    },
    {
      name: "extraction scene proposals",
      cmd: "narrative_extraction_list_scene_proposals",
      args: { payload: { projectId: ws.projectId, sceneId: "no-such-scene" } },
    },
    {
      name: "extraction redecidable proposals",
      cmd: "narrative_extraction_list_redecidable_proposals",
      args: { payload: { projectId: ws.projectId } },
    },
    {
      name: "maintenance inbox",
      cmd: "narrative_maintenance_inbox_list",
      args: { payload: { projectId: ws.projectId } },
    },
    {
      name: "maintenance health summary",
      cmd: "narrative_maintenance_health_summary",
      args: { payload: { projectId: ws.projectId } },
    },
    {
      name: "stale proposal count",
      cmd: "narrative_maintenance_stale_proposal_count",
      args: { payload: { projectId: ws.projectId } },
    },
    {
      name: "stale proposal scenes",
      cmd: "narrative_maintenance_stale_proposal_scenes",
      args: { payload: { projectId: ws.projectId } },
    },
    {
      name: "snapshot restore context",
      cmd: "project_snapshot_restore_context",
      args: {
        projectId: ws.projectId,
        snapshotId: ws.snapshotId,
        scopes: ["labels"],
      },
    },
  ];
}

/** Writes and denied reads the restricted profile must keep refusing. */
function refusedCalls(ws: Workspace): ReadCall[] {
  const sql = (
    name: string,
    query: string,
    params: unknown[] = [],
    method = "run",
  ) => ({
    name,
    cmd: "db_execute",
    args: { sql: query, params, method },
  });
  return [
    // closed tables (reads), by the ledger's own names
    ...NATIVE_CLOSED_TABLES.map((table) =>
      sql(
        `closed read ${table}`,
        `SELECT * FROM "${table}" LIMIT 1`,
        [],
        "all",
      ),
    ),
    sql(
      "closed read mixed with a read-open table",
      "SELECT c.content FROM chat_messages c JOIN narrative_proposals p ON 1 = 1",
      [],
      "all",
    ),
    // DML on the read-open class (Negative (18))
    sql(
      "chat_sessions insert",
      "INSERT INTO chat_sessions(id, project_id) VALUES ('x', 'y')",
    ),
    sql(
      "chat_sessions update",
      "UPDATE chat_sessions SET project_id = 'z' WHERE id = 'own-session'",
    ),
    sql(
      "chat_sessions update node_id",
      "UPDATE chat_sessions SET node_id = NULL",
    ),
    sql(
      "chat_sessions delete",
      "DELETE FROM chat_sessions WHERE id = 'own-session'",
    ),
    sql(
      "chat_messages update (reads columns)",
      "UPDATE chat_messages SET content = content || '!' WHERE id = 'own-m1'",
    ),
    sql(
      "chat_messages update (constants)",
      "UPDATE chat_messages SET is_starred = 1",
    ),
    sql(
      "chat_messages delete",
      "DELETE FROM chat_messages WHERE id = 'own-m1'",
    ),
    sql(
      "cte insert into the ledger",
      "WITH s AS (SELECT 1 AS n) INSERT INTO chat_sessions(id, project_id) SELECT 'x', 'y' FROM s",
    ),
    sql(
      "cte delete from the ledger",
      "WITH s AS (SELECT id FROM chat_messages) DELETE FROM chat_messages WHERE id IN (SELECT id FROM s)",
    ),
    sql(
      "upsert into the ledger",
      "INSERT INTO chat_sessions(id, project_id) VALUES ('own-session', 'p') ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id",
    ),
    sql("feed table delete", "DELETE FROM change_events"),
    // RETURNING, and a write dressed as a read to a table outside the ledger
    sql(
      "returning",
      "INSERT INTO app_settings(key, value) VALUES ('k', 'v') RETURNING value",
      [],
      "all",
    ),
    sql(
      "cte write elsewhere reading the ledger",
      "WITH s AS (SELECT content FROM chat_messages) INSERT INTO app_settings(key, value) SELECT 'leak', content FROM s",
    ),
    {
      name: "batch with a ledger write",
      cmd: "db_execute_batch",
      args: {
        statements: [
          {
            sql: "SELECT count(*) AS n FROM chat_sessions",
            params: [],
            method: "all",
          },
          { sql: "DELETE FROM chat_sessions", params: [], method: "run" },
        ],
      },
    },
    // not in the own-data-read ledger
    {
      name: "claim_task",
      cmd: "narrative_extraction_claim_task",
      args: { payload: {} },
    },
    {
      name: "pack_context",
      cmd: "nir1_pack_context",
      args: { projectId: ws.projectId },
    },
  ];
}

/**
 * A digest of every table of the workspace database. The rows are read in a
 * separate process: opening the same SQLite file from a second library inside
 * this process (next to Native's connection) can drop Native's POSIX locks and
 * crash the worker.
 * The digest itself is computed in this process, over those rows.
 */
async function dataDigest(workspacePath: string): Promise<string | null> {
  try {
    const db = await openSqliteInChildProcess(
      path.join(workspacePath, "grimodex.db"),
      { readOnly: true },
    );
    try {
      const hash = createHash("sha256");
      const tables = await db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all();
      for (const { name } of tables) {
        // Native's own ai audit appends are out of scope for "the author's data".
        if (name === "ai_audit_events") continue;
        hash.update(String(name));
        const rows = await db
          .prepare('SELECT * FROM "' + String(name) + '"')
          .all();
        for (const row of rows) {
          hash.update(
            JSON.stringify(row, (_k, v) =>
              typeof v === "bigint" ? String(v) : v,
            ),
          );
        }
      }
      return hash.digest("hex");
    } finally {
      await db.close();
    }
  } catch {
    return null;
  }
}

/** Rows of the workspace database, read in a separate process (see above). */
async function queryRows(
  workspacePath: string,
  sql: string,
): Promise<unknown[]> {
  const db = await openSqliteInChildProcess(
    path.join(workspacePath, "grimodex.db"),
    { readOnly: true },
  );
  try {
    const rows = await db.prepare(sql).all();
    // 従来どおり JSON の形を通す（BigInt は文字列）。
    return JSON.parse(
      JSON.stringify(rows, (_k, v) => (typeof v === "bigint" ? String(v) : v)),
    ) as unknown[];
  } finally {
    await db.close();
  }
}

function leavesNoCredential(envelope: Envelope): void {
  expect(JSON.stringify(envelope)).not.toContain(CREDENTIAL_SENTINEL);
  expect(JSON.stringify(envelope).toLowerCase()).not.toContain("bearer ");
}

it("publishes a relation review page through the router and Native before and after activation", async () => {
  const rig = await startMain(newAppData());
  const ws = await seedWorkspace(rig);
  const bodyMarker = "BulkReviewBodyMarker_X8";
  const titleMarker = "BulkReviewTitleMarker_Q4";
  const sceneId = randomUUID();
  const title = titleMarker;
  const content = JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: `Visible A Visible B ${bodyMarker}` }],
      },
    ],
  });
  ok(
    await rig.route("tree_node_create", {
      payload: {
        projectId: ws.projectId,
        sessionId: "session",
        requestId: randomUUID(),
        eventUid: randomUUID(),
        origin: "human",
        authorityRoute: "human-direct",
        caller: "human-ui",
        controls: [
          "runtime-policy",
          "actor-context",
          "typed-writer",
          "occ",
          "change-event",
          "change-feed",
        ],
        provenance: null,
        writesAuthorityProtectedField: false,
        originalTransactionId: null,
        undoJournalId: null,
        id: sceneId,
        nodeType: "scene",
        title,
        sortOrder: "z9",
        content,
        canonicalPayload: { parentId: null, sortOrder: "z9", title },
      },
    }),
  );
  for (const entryId of ["bulk-visible-a", "bulk-visible-b"]) {
    ok(
      await rig.route("db_execute", {
        sql: "INSERT INTO scene_codex_mentions (scene_id, codex_entry_id, source, role) VALUES (?, ?, 'body', 'mentioned')",
        params: [sceneId, entryId],
        method: "run",
      }),
    );
  }
  const stored = ok<{ rows: { content: string; title: string }[] }>(
    await rig.route("db_execute", {
      sql: "SELECT content, title FROM tree_nodes WHERE id = ?",
      params: [sceneId],
      method: "all",
    }),
  ).rows[0];
  expect(stored.content).toContain(bodyMarker);
  expect(stored.title).toContain(titleMarker);
  const list = () =>
    rig.route("nir1_entity_relation_bulk_review_list", {
      expectedWorkspacePath: ws.path,
      projectId: ws.projectId,
      cursor: null,
      limit: 50,
    });
  const page = ok<{
    rows: { relationId: string; initialScene: { sceneId: string } | null }[];
    excludedRelationCount: number;
    skippedNameRecordCount: number;
    affectedRelations: unknown[];
    excludedByRevision: unknown[];
    nextCursor: string | null;
  }>(await list());
  expect(page).toMatchObject({
    rows: expect.any(Array),
    excludedRelationCount: expect.any(Number),
    skippedNameRecordCount: expect.any(Number),
  });
  // 件数は固定。sample 作品の関係 9 件は seed 由来で、一覧の対象に入る。
  expect(page.rows).toHaveLength(10);
  const visible = page.rows.find(
    (row) => row.relationId === "bulk-visible-relation",
  );
  expect(visible).toBeDefined();
  expect(
    page.rows.some((row) => row.relationId === "bulk-hidden-relation"),
  ).toBe(false);
  expect(page.excludedRelationCount).toBe(1);
  expect(page.skippedNameRecordCount).toBe(0);
  expect(page.affectedRelations).toEqual([]);
  expect(page.excludedByRevision).toEqual([]);
  expect(page.nextCursor).toBeNull();
  expect(visible?.initialScene?.sceneId).toBe(sceneId);
  expect(JSON.stringify(page)).not.toContain(bodyMarker);
  expect(JSON.stringify(page)).not.toContain(titleMarker);
  for (const row of page.rows) {
    expect(Object.keys(row).sort()).toEqual([
      "approvedRevisionIds",
      "currentScenes",
      "directionality",
      "earlierApprovedSceneId",
      "from",
      "initialScene",
      "initialSceneReason",
      "inverseLabel",
      "label",
      "relationId",
      "relationType",
      "staleReason",
      "status",
      "to",
      "updatedAt",
      "version",
    ]);
  }
  expect(JSON.stringify(page)).not.toContain('"title"');
  expect(JSON.stringify(page)).not.toContain('"content"');
  expect(JSON.stringify(page)).not.toContain("bulk-hidden-relation");
  expect(JSON.stringify(page)).not.toContain("Hidden endpoint");
  await rig.activate();
  expect(ok(await list())).toEqual(page);
});

describe("own-data-read through the real router, gate and Native", () => {
  it("the test fixture policy is exactly what Native publishes", async () => {
    const appData = newAppData();
    const first = newBackend(appData);
    const status = JSON.parse(await first.initializeProfileEgress!()) as {
      sqlPolicy: Record<string, unknown>;
    };
    expect(status.sqlPolicy).toEqual({
      version: 3,
      closedTables: [...NATIVE_CLOSED_TABLES],
      readOpenTables: [...NATIVE_READ_OPEN_TABLES],
      readOpenColumns: NATIVE_READ_OPEN_COLUMNS,
    });
  });

  it("restricted reads follow the opening; writes, closed tables and credentials never open", async () => {
    const appData = newAppData();
    const rig = await startMain(appData);
    expect(rig.gate.restricted).toBe(false);
    const ws = await seedWorkspace(rig);
    await applyChronicleEvent(rig, ws.path, ws.projectId);

    // The baseline: what an unrestricted profile returns for each read.
    const baseline = new Map<string, unknown>();
    for (const call of readCalls(ws)) {
      const envelope = await rig.route(call.cmd, call.args);
      baseline.set(call.name, readOutcome(call, envelope));
      leavesNoCredential(envelope);
    }
    expect(
      JSON.stringify(baseline.get("chat history")),
      "the baseline holds the author's own chat",
    ).toContain("灯台");
    expect(
      JSON.stringify(
        baseline.get("chronicle record comparison (applied record)"),
      ),
      "the baseline holds the applied record, not null",
    ).toContain("灯台の灯が消えた夜");
    const digestBefore = await dataDigest(ws.path);
    expect(
      digestBefore,
      "the unchanged-data check needs node:sqlite (Node 22.13+)",
    ).not.toBeNull();

    await rig.activate();
    expect(rig.gate.restricted).toBe(true);
    expect(rig.gate.unavailable).toBe(false);

    let digestBeforeCall = digestBefore;
    for (const call of readCalls(ws)) {
      const envelope = await rig.route(call.cmd, call.args);
      leavesNoCredential(envelope);
      if (rig.open) {
        expect(readOutcome(call, envelope), call.name).toEqual(
          baseline.get(call.name),
        );
        // 各 command の呼出しの前後で保存データの digest が変わらない。
        const digestAfterCall = await dataDigest(ws.path);
        expect(digestAfterCall, `${call.name}: stored data unchanged`).toBe(
          digestBeforeCall,
        );
        digestBeforeCall = digestAfterCall;
      } else {
        expect(failureOf(envelope), call.name).toContain(MARKER);
      }
    }

    for (const call of refusedCalls(ws)) {
      const envelope = await rig.route(call.cmd, call.args);
      leavesNoCredential(envelope);
      expect(failureOf(envelope), call.name).toContain(MARKER);
    }
    // Native's DML arm is the authority for ledger writes, independent of Main's
    // early classification (K3/2 Negative (18)). Called straight into Native
    // with the Main-issued identity. A form that also reads columns reaches the
    // DML arm only once the read-open class is open; before that the read arm
    // rejects it first.
    const identity = JSON.stringify(rig.gate.issueCallerIdentity(7));
    for (const [sql, readsColumns] of [
      ["INSERT INTO chat_sessions(id, project_id) VALUES ('x', 'y')", false],
      ["UPDATE chat_sessions SET project_id = 'z'", false],
      ["UPDATE chat_sessions SET node_id = NULL", false],
      ["DELETE FROM chat_sessions", false],
      ["UPDATE chat_messages SET is_starred = 1", false],
      [
        "UPDATE chat_messages SET content = content || '!' WHERE id = 'own-m1'",
        true,
      ],
      [
        "UPDATE chat_sessions SET node_id = node_id WHERE id = 'own-session'",
        true,
      ],
    ] as const) {
      const message = await rig.nativeDbExecute(sql, [], "run", identity).then(
        () => "",
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      );
      expect(message, sql).toContain(MARKER);
      if (rig.open || !readsColumns) {
        expect(message, sql).toContain("protected DML target");
      }
    }

    // Nothing the restricted profile did changed the author's data.
    const digestAfter = await dataDigest(ws.path);
    expect(digestAfter).toBe(digestBefore);
    const survivors = ok<{ rows: Array<Record<string, unknown>> }>(
      await rig.route("db_execute", {
        sql: "SELECT key FROM app_settings WHERE key IN ('leak', 'k')",
        params: [],
        method: "all",
      }),
    );
    expect(survivors.rows).toEqual([]);
  });

  it("ordinary non-ledger work keeps running while restricted (unchanged)", async () => {
    const appData = newAppData();
    const rig = await startMain(appData);
    await seedWorkspace(rig);
    await rig.activate();
    ok(
      await rig.route("db_execute", {
        sql: "INSERT INTO app_settings(key, value) VALUES (?, ?)",
        params: ["own-data-read-probe", "v"],
        method: "run",
      }),
    );
    const read = await rig.route("db_execute", {
      sql: "SELECT value FROM app_settings WHERE key = ?",
      params: ["own-data-read-probe"],
      method: "all",
    });
    expect(
      JSON.stringify(ok(read)),
      "app_settings is not a ledger table",
    ).toContain('"v"');
  });

  it("a process restarted on a restricted profile behaves the same", async () => {
    const appData = newAppData();
    const first = await startMain(appData);
    const ws = await seedWorkspace(first);
    await applyChronicleEvent(first, ws.path, ws.projectId);
    const baseline = new Map<string, unknown>();
    for (const call of readCalls(ws)) {
      baseline.set(
        call.name,
        readOutcome(call, await first.route(call.cmd, call.args)),
      );
    }
    await first.activate();
    first.exit();

    const restarted = await startMain(appData);
    expect(restarted.gate.restricted).toBe(true);
    ok(await restarted.route("open_workspace", { path: ws.path }));
    for (const call of readCalls(ws)) {
      const envelope = await restarted.route(call.cmd, call.args);
      leavesNoCredential(envelope);
      if (restarted.open) {
        expect(readOutcome(call, envelope), call.name).toEqual(
          baseline.get(call.name),
        );
      } else {
        expect(failureOf(envelope), call.name).toContain(MARKER);
      }
    }
    for (const call of refusedCalls(ws)) {
      expect(
        failureOf(await restarted.route(call.cmd, call.args)),
        call.name,
      ).toContain(MARKER);
    }
  });

  it("refuses at invoke while an activation is in flight (Negative (3))", async () => {
    const appData = newAppData();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rig = await startMain(appData, { holdActivation: held });
    const ws = await seedWorkspace(rig);
    const activation = rig.activate();
    await vi.waitFor(() => expect(rig.gate.activating).toBe(true));
    expect(rig.gate.restricted).toBe(true);
    for (const call of readCalls(ws)) {
      expect(
        failureOf(await rig.route(call.cmd, call.args)),
        call.name,
      ).toContain(MARKER);
    }
    release();
    await activation;
  });

  it("refuses everything own-data-read when the Native gate is unavailable", async () => {
    const appData = newAppData();
    const rig = await startMain(appData, { unavailable: true });
    expect(rig.gate.unavailable).toBe(true);
    expect(
      await rig.route("author_declaration_summary", {
        projectId: "private-project-827",
      }),
    ).toStrictEqual({
      ok: false,
      error: `${MARKER} own-data-read: route author_declaration_summary is unavailable until the Native profile gate is ready`,
    });
    for (const call of readCalls({
      path: "/none",
      projectId: "p",
      runId: "r",
      snapshotId: "s",
      codexEntryId: "e",
    })) {
      expect(
        failureOf(await rig.route(call.cmd, call.args)),
        call.name,
      ).toContain(MARKER);
    }
  });

  it("Native alone rejects a classified write, whatever Main sends (authority)", async () => {
    const appData = newAppData();
    const rig = await startMain(appData);
    await seedWorkspace(rig);
    await rig.activate();
    const identity = rig.gate.issueCallerIdentity(7);
    // Skipping Main's classification path: a statement Main classified
    // own-data-read is read-only-checked inside Native.
    await expect(
      rig.nativeDbExecute(
        "INSERT INTO app_settings(key, value) VALUES ('direct', 'v')",
        [],
        "run",
        JSON.stringify(identity),
        true,
      ),
    ).rejects.toThrow(/not read-only/);
  });

  it("saves a manuscript body bundle with foreshadow anchors the same way restricted and unrestricted (Positive (2))", async () => {
    const BODY = "灯台の灯が消えた夜、伏線の種と回収の一文を書く。";
    const saveOn = async (restrict: boolean) => {
      const rig = await startMain(newAppData());
      const ws = await seedWorkspace(rig);
      const scene = (
        await queryRows(
          ws.path,
          "SELECT id FROM tree_nodes WHERE node_type = 'scene' ORDER BY id LIMIT 1",
        )
      )[0] as { id: string };
      // Every foreshadow the scene already touches needs its base version.
      const foreshadows = (await queryRows(
        ws.path,
        "SELECT id, version FROM foreshadows ORDER BY id",
      )) as Array<{ id: string; version: string }>;
      const [setupOf, payoffOf] = foreshadows;
      expect(
        setupOf && payoffOf,
        "the sample has two foreshadows",
      ).toBeTruthy();
      if (restrict) {
        await rig.activate();
        expect(rig.gate.restricted).toBe(true);
      }
      const sceneVersion = (
        (
          await queryRows(
            ws.path,
            `SELECT version FROM tree_nodes WHERE id = '${scene.id}'`,
          )
        )[0] as { version: string }
      ).version;
      const payload = {
        sceneId: scene.id,
        projectId: ws.projectId,
        requestId: `req-${restrict ? "r" : "u"}`,
        sessionId: "renderer-scene-body",
        eventUid: `evt-${restrict ? "r" : "u"}`,
        origin: "human",
        includeSidecars: true,
        baseVersion: Number(sceneVersion),
        updatedAt: "2026-10-18T00:00:00.000Z",
        contentJson: JSON.stringify({
          type: "doc",
          content: [
            { type: "paragraph", content: [{ type: "text", text: BODY }] },
          ],
        }),
        charCount: BODY.length,
        docContentSize: BODY.length + 2,
        placedBeatPreview: null,
        unplacedBeatsDoc: "[]",
        unplacedBeatPreview: null,
        authorshipSpans: [
          {
            fromPos: 0,
            toPos: 5,
            source: "human",
            model: null,
            timestamp: null,
            chatMsgId: null,
            traceId: null,
          },
        ],
        foreshadowBaseVersions: Object.fromEntries(
          foreshadows.map((row) => [row.id, Number(row.version)]),
        ),
        foreshadowSetups: [
          {
            id: "da1-setup-anchor",
            foreshadowId: setupOf.id,
            baseVersion: Number(setupOf.version),
            fromPos: 1,
            toPos: 6,
          },
        ],
        foreshadowPayoffs: [
          {
            foreshadowId: payoffOf.id,
            baseVersion: Number(payoffOf.version),
            fromPos: 8,
            toPos: 14,
          },
        ],
        annotationAnchors: [],
        beatMentions: [],
        beatPovOverrides: [],
      };
      const result = ok<{ contentVersion: number }>(
        await rig.route("save_scene_body_bundle", { payload }),
      );
      expect(result.contentVersion).toBeGreaterThan(Number(sceneVersion));
      expect(
        rig.gate.restricted,
        "the save does not lift the restriction",
      ).toBe(restrict);
      const anchors = JSON.parse(
        await rig.nativeForeshadowAnchors(scene.id),
      ) as {
        setups: Array<Record<string, unknown>>;
        payoffs: Array<Record<string, unknown>>;
      };
      const stored = {
        body: await queryRows(
          ws.path,
          `SELECT content FROM tree_nodes WHERE id = '${scene.id}'`,
        ),
        setup: await queryRows(
          ws.path,
          "SELECT foreshadow_id, scene_id, from_pos, to_pos FROM foreshadow_setups WHERE id = 'da1-setup-anchor'",
        ),
        payoff: await queryRows(
          ws.path,
          `SELECT payoff_scene_id, payoff_from_pos, payoff_to_pos FROM foreshadows WHERE id = '${payoffOf.id}'`,
        ),
      };
      return {
        stored,
        anchors,
        sceneId: scene.id,
        setupId: setupOf.id,
        payoffId: payoffOf.id,
      };
    };

    const unrestricted = await saveOn(false);
    const restricted = await saveOn(true);

    // The body and both anchors are persisted under the restriction ...
    expect(JSON.stringify(restricted.stored.body)).toContain(BODY);
    expect(restricted.stored.setup).toEqual([
      {
        foreshadow_id: restricted.setupId,
        scene_id: restricted.sceneId,
        from_pos: 1,
        to_pos: 6,
      },
    ]);
    expect(restricted.stored.payoff).toEqual([
      {
        payoff_scene_id: restricted.sceneId,
        payoff_from_pos: 8,
        payoff_to_pos: 14,
      },
    ]);
    expect(JSON.stringify(restricted.anchors)).toContain("da1-setup-anchor");
    // ... and are the same rows an unrestricted profile persists.
    expect(restricted.stored).toEqual(unrestricted.stored);
    expect(restricted.anchors).toEqual(unrestricted.anchors);
  });
});

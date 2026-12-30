// list_backups / restore_backup の napi 境界契約。
// 実SQLiteファイルで .db / .db.gz、破損・traversal非破壊、安全退避、
// migration非互換候補の適用前拒否を確認する。共有Rust本体の細かい分岐はcrate単体テストが担う。

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import initSqlJs from "sql.js/dist/sql-asm.js";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { Backend } = require(join(here, "..", "grimodex-node.node"));
const SQL = await initSqlJs();

function makeFixture(label) {
  const root = mkdtempSync(join(tmpdir(), `grimodex-backup-${label}-`));
  const appData = join(root, "app-data");
  const workspace = join(root, "workspace");
  const backups = join(workspace, "backups");
  // Keep ordinary backup-list/restore fixtures free of the detached automatic
  // backup writer. Tests that exercise trusted automatic backup creation opt
  // in explicitly in writeBackupViaTrustedOpen below.
  mkdirSync(appData, { recursive: true });
  writeFileSync(
    join(appData, "global-settings.json"),
    JSON.stringify({
      recentWorkspaces: [],
      lastActiveWorkspace: null,
      theme: "system",
      uiLanguage: "ja",
      uiScale: 100,
      showLauncherOnStartup: false,
      userPreferences: { "data.autoBackup": "false" },
    }),
  );
  const backend = new Backend(appData);
  return {
    root,
    workspace,
    backups,
    backend,
    cleanup: () =>
      rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 50,
      }),
  };
}

async function rows(backend, sql, params = [], method = "all") {
  return JSON.parse(await backend.dbExecute(sql, params, method)).rows;
}

async function waitForNewBackup(backend, workspace, before, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const created = JSON.parse(await backend.listBackups()).find(
      ({ fileName }) => !before.has(fileName),
    );
    if (created) return created;
    // The previous open may still own the path-scoped maintenance claim.
    // Reopen until a retry can schedule the worker that observes the newly
    // enabled automatic-backup setting.
    await backend.openWorkspace(workspace);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`automatic backup was not created within ${timeoutMs}ms`);
}

async function createAutomaticBackup(backend, workspace) {
  const before = new Set(
    JSON.parse(await backend.listBackups()).map(({ fileName }) => fileName),
  );
  const settings = JSON.parse(await backend.getGlobalSettings());
  settings.userPreferences = {
    ...(settings.userPreferences ?? {}),
    "data.autoBackup": "true",
    "data.backupInterval": "0",
  };
  await backend.saveGlobalSettings(settings);
  await backend.openWorkspace(workspace);
  return waitForNewBackup(backend, workspace, before);
}

async function writeBackupViaTrustedOpen(backend, workspace, path) {
  const created = await createAutomaticBackup(backend, workspace);
  const compressed = readFileSync(join(workspace, "backups", created.fileName));
  writeFileSync(
    path,
    path.endsWith(".gz") ? compressed : gunzipSync(compressed),
  );
}

async function seedVersion(backend, version) {
  await rows(
    backend,
    "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('backup-test-version', ?)",
    [version],
    "run",
  );
}

async function readVersion(backend) {
  const result = await rows(
    backend,
    "SELECT value FROM app_settings WHERE key = 'backup-test-version'",
    [],
    "get",
  );
  return result[0]?.value;
}

test("workspace未openでは listBackups はrejectし restoreBackup はClosed outcomeを返す", async (t) => {
  const fixture = makeFixture("no-workspace");
  t.after(fixture.cleanup);

  await assert.rejects(fixture.backend.listBackups(), /No workspace is open/);
  const restore = JSON.parse(
    await fixture.backend.restoreBackup("grimodex-20260711-120000.db"),
  );
  assert.deepEqual(
    {
      status: restore.status,
      operationOutcome: restore.operationOutcome,
      contentEffect: restore.contentEffect,
      reasonCode: restore.reasonCode,
    },
    {
      status: "closed",
      operationOutcome: "unknown",
      contentEffect: "none",
      reasonCode: "no-workspace",
    },
  );
});

test("listBackupsはdb/db.gzだけを新しい順でcamelCase DTOにする", async (t) => {
  const fixture = makeFixture("list");
  t.after(fixture.cleanup);
  await fixture.backend.openWorkspace(fixture.workspace);
  rmSync(fixture.backups, { recursive: true, force: true });
  mkdirSync(fixture.backups, { recursive: true });

  const oldDb = join(fixture.backups, "grimodex-20260710-120000.db");
  const newGz = join(fixture.backups, "grimodex-20260711-120000.db.gz");
  writeFileSync(oldDb, "plain");
  writeFileSync(newGz, "gzip");
  writeFileSync(join(fixture.backups, "grimodex-ignored.db.tmp"), "tmp");
  writeFileSync(join(fixture.backups, "other.db"), "other");
  utimesSync(
    oldDb,
    new Date("2026-07-10T12:00:00Z"),
    new Date("2026-07-10T12:00:00Z"),
  );
  utimesSync(
    newGz,
    new Date("2026-07-11T12:00:00Z"),
    new Date("2026-07-11T12:00:00Z"),
  );

  const listed = JSON.parse(await fixture.backend.listBackups());
  assert.deepEqual(
    listed.map(({ fileName, sizeBytes, format }) => ({
      fileName,
      sizeBytes,
      format,
    })),
    [
      {
        fileName: "grimodex-20260711-120000.db.gz",
        sizeBytes: 4,
        format: "db.gz",
      },
      {
        fileName: "grimodex-20260710-120000.db",
        sizeBytes: 5,
        format: "db",
      },
    ],
  );
  assert.ok(listed[0].modifiedMs > listed[1].modifiedMs);
});

test("C2-ZCのstaged runtime backup名はlist/restoreのproduction契約を通る", async (t) => {
  const fixture = makeFixture("c2zc-runtime-name");
  t.after(fixture.cleanup);
  await fixture.backend.openWorkspace(fixture.workspace);

  await seedVersion(fixture.backend, "fixture");
  const backupName = "grimodex-c2zc-restore-fixture.backup.db";
  await writeBackupViaTrustedOpen(
    fixture.backend,
    fixture.workspace,
    join(fixture.backups, backupName),
  );

  const listed = JSON.parse(await fixture.backend.listBackups());
  assert.equal(
    listed.filter(({ fileName }) => fileName === backupName).length,
    1,
  );

  await seedVersion(fixture.backend, "live");
  await fixture.backend.restoreBackup(backupName);
  assert.equal(await readVersion(fixture.backend), "fixture");
});

test("restoreBackupは.dbをroundtripし復元直前の安全退避を残す", async (t) => {
  const fixture = makeFixture("plain");
  t.after(fixture.cleanup);
  await fixture.backend.openWorkspace(fixture.workspace);
  mkdirSync(fixture.backups, { recursive: true });

  await seedVersion(fixture.backend, "v1");
  const backupName = "grimodex-20260711-120000.db";
  await writeBackupViaTrustedOpen(
    fixture.backend,
    fixture.workspace,
    join(fixture.backups, backupName),
  );
  await seedVersion(fixture.backend, "v2");

  const staleKey = await fixture.backend.codexRebuildMatcher([
    {
      id: "stale-entry",
      name: "旧DB人物",
      entryType: "character",
      aliases: [],
      excludedAliases: [],
    },
  ]);
  assert.equal(
    JSON.parse(await fixture.backend.codexMatchText("旧DB人物", [], staleKey))
      .length,
    1,
  );

  await fixture.backend.restoreBackup(backupName);

  assert.equal(await readVersion(fixture.backend), "v1");
  assert.equal(
    JSON.parse(await fixture.backend.codexMatchText("旧DB人物", [], staleKey)),
    null,
    "restore hook clears the DB-derived matcher",
  );
  const listed = JSON.parse(await fixture.backend.listBackups());
  assert.ok(listed.length >= 2, "元バックアップに加えv2の安全退避を残す");
  assert.equal(
    listed
      .filter(({ fileName }) => fileName !== backupName)
      .some(({ format }) => format === "db.gz"),
    true,
  );
  assert.equal(statSync(join(fixture.workspace, "grimodex.db")).isFile(), true);
  assert.throws(
    () => statSync(join(fixture.workspace, "grimodex.db.restore-tmp")),
    /ENOENT/,
  );
});

test("restoreBackupは.db.gzを展開してroundtripする", async (t) => {
  const fixture = makeFixture("gzip");
  t.after(fixture.cleanup);
  await fixture.backend.openWorkspace(fixture.workspace);
  mkdirSync(fixture.backups, { recursive: true });

  await seedVersion(fixture.backend, "gz-v1");
  const backupName = "grimodex-20260711-120000.db.gz";
  await writeBackupViaTrustedOpen(
    fixture.backend,
    fixture.workspace,
    join(fixture.backups, backupName),
  );
  await seedVersion(fixture.backend, "gz-v2");

  await fixture.backend.restoreBackup(backupName);
  assert.equal(await readVersion(fixture.backend), "gz-v1");
});

test("automatic backup restores working memory, observations and the linked vector", async (t) => {
  const fixture = makeFixture("mastra-memory");
  const { backend, workspace } = fixture;
  t.after(async () => {
    try {
      await backend.shutdownWorkspaceLifecycle();
    } finally {
      fixture.cleanup();
    }
  });
  await backend.openWorkspace(workspace);
  const projectId = "default-project";
  const resourceId = projectId;
  const threadId = "backup-thread";
  const messageId = "backup-message";
  const indexName = "backup-index";
  const createdAt = "2026-11-30T00:00:00.000Z";
  await backend.memoryResourceWrite({
    operation: "save",
    id: resourceId,
    projectId,
    workingMemory: "Write in the first person.",
  });
  await backend.memoryThreadWrite({
    operation: "save",
    thread: { id: threadId, resourceId, title: "The crossing" },
  });
  const key = { runId: "backup-run", turnId: "backup-turn" };
  await backend.agentRunStart({
    ...key,
    projectId,
    chatSessionId: threadId,
    route: "mastra",
    mastraMemoryTurn: true,
    originUserMessageId: messageId,
    modelProviderId: "fixture",
    modelId: "fixture",
    endpointHash: "fixture",
  });
  await backend.memoryMessageWrite({
    operation: "save",
    ...key,
    messages: [
      {
        id: messageId,
        threadId,
        role: "user",
        createdAt,
        content: { text: "A ferry arrives." },
      },
    ],
  });
  await backend.agentRunFinishWithoutMessages({
    runId: key.runId,
    expectedVersion: 0,
    target: "completed",
  });
  await backend.memoryObservationalMemoryWrite({
    operation: "save",
    record: {
      id: "backup-observation",
      resourceId,
      threadId,
      createdAt,
      updatedAt: createdAt,
      originType: "initial",
      generationCount: 0,
      activeObservations: "The ferry has arrived.",
      observedMessageIds: [messageId],
    },
  });
  await backend.memoryVectorCreateIndex(indexName, 2);
  const metadata = { messageId };
  await backend.memoryVectorUpsert(indexName, [
    {
      id: "ferry",
      vector: [0, 1],
      metadata,
      messageId,
      projectId,
    },
  ]);

  async function readMemory() {
    const resource = JSON.parse(
      await backend.memoryResourceRead({ operation: "get", projectId }),
    );
    const observation = JSON.parse(
      await backend.memoryObservationalMemoryRead({
        operation: "get",
        threadId,
        resourceId,
      }),
    );
    const vectors = JSON.parse(
      await backend.memoryVectorQuery(indexName, [0, 1], 1),
    );
    return { workingMemory: resource.workingMemory, observation, vectors };
  }
  const original = await readMemory();
  assert.equal(original.workingMemory, "Write in the first person.");
  assert.equal(
    original.observation.activeObservations,
    "The ferry has arrived.",
  );
  assert.deepEqual(original.observation.observedMessageIds, [messageId]);
  assert.deepEqual(original.vectors, [
    { id: "ferry", score: 1, metadata, messageId },
  ]);
  const backup = await createAutomaticBackup(backend, workspace);

  await backend.memoryResourceWrite({
    operation: "update",
    id: resourceId,
    workingMemory: null,
  });
  await backend.memoryObservationalMemoryWrite({
    operation: "clear",
    threadId,
    resourceId,
  });
  await backend.memoryVectorDelete(indexName, "ferry");
  assert.deepEqual(await readMemory(), {
    workingMemory: null,
    observation: null,
    vectors: [],
  });

  const result = JSON.parse(await backend.restoreBackup(backup.fileName));
  assert.equal(result.status, "restored");
  assert.deepEqual(await readMemory(), original);
});

test("traversalと破損backupは現行DBを変更しない", async (t) => {
  const fixture = makeFixture("invalid");
  t.after(fixture.cleanup);
  await fixture.backend.openWorkspace(fixture.workspace);
  mkdirSync(fixture.backups, { recursive: true });
  await seedVersion(fixture.backend, "live");

  for (const name of [
    "../grimodex.db",
    "sub/grimodex-x.db",
    "grimodex\\x.db",
    "grimodex-../x.db",
    "evil.db",
  ]) {
    const result = JSON.parse(await fixture.backend.restoreBackup(name));
    assert.equal(result.status, "unchanged");
    assert.equal(result.operationOutcome, "failed");
    assert.equal(result.contentEffect, "none");
    assert.equal(await readVersion(fixture.backend), "live");
  }

  const corrupt = "grimodex-20260711-120000.db";
  writeFileSync(join(fixture.backups, corrupt), "not a sqlite database");
  const corruptResult = JSON.parse(
    await fixture.backend.restoreBackup(corrupt),
  );
  assert.equal(corruptResult.status, "unchanged");
  assert.equal(corruptResult.operationOutcome, "failed");
  assert.equal(corruptResult.contentEffect, "none");
  assert.equal(await readVersion(fixture.backend), "live");
  assert.equal(statSync(join(fixture.workspace, "grimodex.db")).isFile(), true);
});

test("migration非互換backupは適用前に拒否して現行DBを維持する", async (t) => {
  const fixture = makeFixture("incompatible");
  t.after(fixture.cleanup);
  await fixture.backend.openWorkspace(fixture.workspace);
  mkdirSync(fixture.backups, { recursive: true });
  await seedVersion(fixture.backend, "live");

  const backupName = "grimodex-20260711-130000.db";
  const incompatible = new SQL.Database();
  incompatible.run("CREATE TABLE projects (x INTEGER)");
  writeFileSync(
    join(fixture.backups, backupName),
    Buffer.from(incompatible.export()),
  );
  incompatible.close();

  const result = JSON.parse(await fixture.backend.restoreBackup(backupName));
  assert.equal(result.status, "unchanged");
  assert.equal(result.operationOutcome, "failed");
  assert.equal(result.contentEffect, "none");
  assert.equal(await readVersion(fixture.backend), "live");
});

// A released build or any other SQLite client: it holds no workspace lease.
// It runs in its own process, like the real one would.
const HOLD_DATABASE = `
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1]);
  db.prepare("SELECT count(*) FROM app_settings").get();
  process.stdin.on("end", () => db.close());
  process.stdin.resume();
  process.stdout.write("holding");
`;

test("restoreBackupは別のprocessがlive DBを開いている間は置き換えず理由を返す", async (t) => {
  const fixture = makeFixture("in-use");
  t.after(fixture.cleanup);
  await fixture.backend.openWorkspace(fixture.workspace);
  mkdirSync(fixture.backups, { recursive: true });

  await seedVersion(fixture.backend, "v1");
  const backupName = "grimodex-20260711-120000.db";
  await writeBackupViaTrustedOpen(
    fixture.backend,
    fixture.workspace,
    join(fixture.backups, backupName),
  );
  await seedVersion(fixture.backend, "v2");

  const holder = spawn(
    process.execPath,
    [
      "--no-warnings",
      "-e",
      HOLD_DATABASE,
      join(fixture.workspace, "grimodex.db"),
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  t.after(() => holder.kill());
  await once(holder.stdout, "data");

  const refused = JSON.parse(await fixture.backend.restoreBackup(backupName));
  assert.deepEqual(
    {
      status: refused.status,
      operationOutcome: refused.operationOutcome,
      contentEffect: refused.contentEffect,
      activation: refused.activation,
      reasonCode: refused.reasonCode,
    },
    {
      status: "activated",
      operationOutcome: "failed",
      contentEffect: "retained",
      activation: "ready",
      reasonCode: "restore-database-in-use",
    },
  );
  assert.equal(await readVersion(fixture.backend), "v2");

  const exited = once(holder, "exit");
  holder.stdin.end();
  await exited;
  const restored = JSON.parse(await fixture.backend.restoreBackup(backupName));
  assert.equal(restored.status, "restored");
  assert.equal(await readVersion(fixture.backend), "v1");
});

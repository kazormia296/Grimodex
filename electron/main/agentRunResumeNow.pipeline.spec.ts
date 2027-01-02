import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it, onTestFinished, vi } from "vitest";
import {
  judgeResume,
  type ResumeExposure,
} from "../shared/agentRunResumeJudge.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import { createProductAgentRunRecording } from "./agentRunRecordingFactory.js";
import { resumeInterruptedRun } from "./agentRunResume.js";
import { readResumeCurrent } from "./agentRunResumeNow.js";
import { resolveAgentRunBinding } from "./agentRunStartBinding.js";
import { createProfileEgressGate } from "./profileEgress.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

const getWindow = vi.hoisted(() => vi.fn());
vi.mock("./windows.js", () => ({ getWindow }));

type NativeBackend = NapiBackendLike &
  Required<
    Pick<
      NapiBackendLike,
      | "seedSampleWorkspace"
      | "openWorkspace"
      | "shutdownWorkspaceLifecycle"
      | "agentRunReadTurnPersistence"
      | "agentRunReadResumeState"
      | "agentRunClaim"
    >
  >;

const ADDON = path.join(
  path.resolve(__dirname, "..", ".."),
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const require = createRequire(import.meta.url);
const { Backend } = require(ADDON) as {
  Backend: new (appData: string) => NativeBackend;
};

const roots: string[] = [];
const backends: NativeBackend[] = [];

afterAll(async () => {
  try {
    for (const backend of backends) {
      expect(
        JSON.parse(await backend.shutdownWorkspaceLifecycle()).status,
      ).toBe("closed");
    }
  } finally {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});

const ownProject = "resume-own";
const otherProject = "resume-other";
const entryId = "resume-entry";
const phaseId = "resume-phase";
const sceneId = "resume-scene";
const defId = "resume-def";
const valueId = "resume-value";
const privateText = "RESUME_PRIVATE_FIXTURE";
const body = JSON.stringify({
  type: "doc",
  content: [
    { type: "paragraph", content: [{ type: "text", text: privateText }] },
  ],
});

/**
 * Native が開く DB を同じ process の SQLite で開閉すると SIGBUS で落ちることがあるため、
 * fixture の文は記録しておき、別 process で開く helper で 1 つの transaction として流す
 * （`mastraReadParity.pipeline.spec.ts` の `insertSeedFromAnotherProcess` と同じ流儀）。
 */
type FixtureDb = {
  prepare(sql: string): {
    run(...params: Array<string | number | null>): void;
  };
};

async function writeFixture(file: string, write: (db: FixtureDb) => void) {
  const statements: Array<{
    sql: string;
    params: Array<string | number | null>;
  }> = [];
  write({
    prepare: (sql) => ({
      run: (...params) => {
        statements.push({ sql, params });
      },
    }),
  });
  const db = await openSqliteInChildProcess(file);
  try {
    await db.exec("BEGIN");
    for (const { sql, params } of statements)
      await db.prepare(sql).run(...params);
    await db.exec("COMMIT");
  } finally {
    await db.close();
  }
}

function seedProject(
  db: FixtureDb,
  projectId: string,
  suffix: string,
  mode: "reading" | "story",
  version: number,
) {
  db.prepare(
    "INSERT INTO projects (id, phase_resolution_mode) VALUES (?, ?)",
  ).run(projectId, mode);
  db.prepare(
    "INSERT INTO tree_nodes (id, project_id, node_type, title, version) VALUES (?, ?, 'scene', ?, ?)",
  ).run(sceneId + suffix, projectId, privateText, version);
  db.prepare(
    "INSERT INTO codex_entries (id, project_id, context_mode, summary, content, version) VALUES (?, ?, 'hidden', ?, ?, ?)",
  ).run(entryId + suffix, projectId, privateText, body, version);
  db.prepare(
    "INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, label, summary_override, content_override, version) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    phaseId + suffix,
    entryId + suffix,
    sceneId + suffix,
    privateText,
    privateText,
    body,
    version,
  );
  db.prepare(
    "INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, include_in_context, version) VALUES (?, ?, 'character', ?, 1, ?)",
  ).run(defId + suffix, projectId, privateText, version);
  db.prepare(
    "INSERT INTO codex_detail_values (id, entry_id, definition_id, value, version) VALUES (?, ?, ?, ?, ?)",
  ).run(
    valueId + suffix,
    entryId + suffix,
    defId + suffix,
    privateText,
    version,
  );
}

async function openFixture(seed: (db: FixtureDb) => void) {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "grimodex-resume-now-")),
  );
  roots.push(root);
  const appData = path.join(root, "app-data");
  mkdirSync(appData);
  const backend = new Backend(appData);
  backends.push(backend);
  const { path: workspacePath } = JSON.parse(
    await backend.seedSampleWorkspace(
      "ja",
      '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    ),
  ) as { path: string };
  const file = path.join(workspacePath, "grimodex.db");
  await writeFixture(file, seed);
  const gate = await createProfileEgressGate(backend);
  const opened = await backend.openWorkspace(workspacePath);
  expect(["ready", "migrated"]).toContain(JSON.parse(opened).status);
  gate.observeWorkspaceOpenResult?.(opened, workspacePath);
  const identity = gate.issueCallerIdentity(7);

  const deps: Parameters<typeof readResumeCurrent>[0] = {
    identity,
    dbExecute: async (sql, params, mode, caller) => {
      const wire = await backend.dbExecute(sql, params, mode, caller);
      expect(wire).not.toContain(privateText);
      return wire;
    },
    async read<T>(start: () => Promise<T>): Promise<T> {
      const wire = await start();
      expect(typeof wire).toBe("string");
      return JSON.parse(wire as string) as T;
    },
  };
  return {
    file,
    backend,
    gate,
    identity,
    workspacePath,
    read: (input: Parameters<typeof readResumeCurrent>[1]) =>
      readResumeCurrent(deps, input),
  };
}

it("Native で本文が空の返答を保存した回の再開結果を claim 前に返す", async () => {
  const scope = { projectId: ownProject, chatSessionId: "resume-chat" };
  const ids = { userMessageId: "user", assistantMessageId: "assistant" };
  const { file, backend, gate, identity, workspacePath } = await openFixture(
    (db) => {
      db.prepare("INSERT INTO projects (id) VALUES (?)").run(scope.projectId);
      db.prepare(
        "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, '')",
      ).run(scope.chatSessionId, scope.projectId);
    },
  );
  const recording = createProductAgentRunRecording({
    backend,
    profile: gate,
    approvalRuns: createAgentApprovalRuns({ onChanged: vi.fn() }),
  });
  onTestFinished(() => recording.shutdown());
  const { legacyRunRecording } = recording;
  if (!legacyRunRecording.enabled || !legacyRunRecording.lifecycle)
    throw new Error("記録器を起動できません");
  const { lifecycle } = legacyRunRecording;
  const selection = { provider: "openai", model: "fixture-model" };
  const binding = resolveAgentRunBinding({}, selection);
  if (!binding || binding.reason) throw new Error("接続先を解決できません");
  const key = { senderId: identity.senderId, operationId: "original-turn" };
  const started = await lifecycle.recorder.start({
    ...scope,
    ...ids,
    ...key,
    ...binding,
    route: "legacy",
    userMessage: privateText,
    w0: {
      userCreatedAt: "2026-12-07T10:00:00.000Z",
      assistantCreatedAt: "2026-12-07T10:00:00.001Z",
      turn: {
        activeSceneId: null,
        effectiveSceneId: null,
        mentionedSceneIds: [],
        mentionedCodexIds: [],
        commandInstruction: null,
      },
      limits: { tokenBudget: 1000, maxToolCalls: 12, maxUserQuestions: 3 },
    },
  });
  expect(started.kind).toBe("recorded");
  const run = await lifecycle.recorder.interrupt(key, "renderer_lost");
  if (run?.status !== "interrupted") throw new Error("回を中断できません");
  await writeFixture(file, (db) => {
    db.prepare(
      "INSERT INTO chat_messages (id, session_id, role, content, metadata) VALUES (?, ?, 'assistant', '', '{}')",
    ).run(ids.assistantMessageId, scope.chatSessionId);
  });
  const saved = vi.spyOn(backend, "agentRunReadTurnPersistence");
  const readState = vi.spyOn(backend, "agentRunReadResumeState");
  const claim = vi.spyOn(backend, "agentRunClaim");
  const sender = Object.assign(new EventEmitter(), {
    id: key.senderId,
    isDestroyed: () => false,
  });
  const win = { id: 1, webContents: sender, isDestroyed: () => false };
  getWindow.mockReturnValue(win);
  const result = await resumeInterruptedRun(
    {
      ...scope,
      ...selection,
      expectedWorkspacePath: workspacePath,
      runId: run.runId,
      expectedVersion: run.version,
      operationId: "resume-turn",
      requestId: "resume-request",
    },
    lifecycle,
    () => ({ sender, win, callerIdentity: identity }),
    gate,
    { backend, capabilities: new Map() },
  );
  expect(saved).toHaveBeenCalledExactlyOnceWith({ ...scope, ...ids });
  expect(JSON.parse(await saved.mock.results[0]!.value)).toMatchObject({
    assistantMessageComplete: true,
    assistantContentPresent: false,
  });
  expect(readState).not.toHaveBeenCalled();
  expect(claim).not.toHaveBeenCalled();
  // 保存済みの返答を確認できたため、状態不明ではなく再開不可が確定する。
  expect(result).toEqual({ status: "not_resumable" });
});

const exposure: ResumeExposure = {
  anchorSceneId: sceneId,
  complete: true,
  items: [
    {
      source: "injection",
      entryId,
      entryVersion: 2,
      appliedPhases: [],
      released: false,
    },
  ],
};
const basisFor = (suffix = "") => [
  { sourceKind: "tree_node", sourceId: sceneId + suffix },
  { sourceKind: "codex_entry", sourceId: entryId + suffix },
  { sourceKind: "codex_detail_definition", sourceId: defId + suffix },
  { sourceKind: "codex_detail_value", sourceId: valueId + suffix },
];

it("Native の現在値は project ごとに限定し、非公開本文を中立化し、版の更新と削除を反映する", async () => {
  const own = await openFixture((db) => {
    seedProject(db, ownProject, "", "reading", 2);
    seedProject(db, otherProject, "-foreign", "story", 7);
  });
  const ownBasis = basisFor();
  const foreignBasis = basisFor("-foreign");
  const input = {
    projectId: ownProject,
    exposure,
    basis: [...ownBasis, ...foreignBasis],
  };
  const currentVersions = (ownVersions: readonly (string | null)[]) =>
    new Map([
      ...ownBasis.map(
        ({ sourceKind, sourceId }, index) =>
          [`${sourceKind}:${sourceId}`, ownVersions[index]] as const,
      ),
      ...foreignBasis.map(
        ({ sourceKind, sourceId }) =>
          [`${sourceKind}:${sourceId}`, null] as const,
      ),
    ]);

  const result = await own.read(input);
  expect(result.kind).toBe("ok");
  if (result.kind !== "ok") return;
  expect(result.current).toEqual(currentVersions(["2", "2", "2", "2"]));
  expect(result.now.resolutionMode).toEqual({
    kind: "resolved",
    mode: "reading",
  });
  expect(result.now.sceneTimeIndex.readingOrder).toEqual(
    new Map([[sceneId, 0]]),
  );
  expect(result.now.entries).toEqual([
    {
      id: entryId,
      version: 2,
      contextMode: "hidden",
      summary: "",
      content: "",
    },
  ]);
  expect(result.now.phases).toEqual([
    {
      id: phaseId,
      entryId,
      anchorNodeId: sceneId,
      version: 2,
      label: "",
      summaryOverride: "",
      contentOverride: "",
      contextModeOverride: null,
      createdAt: expect.any(String),
      updatedAt: "",
    },
  ]);
  // 同じ DB の別 project にある項目の ID を露出に入れても、自 project の読みには現れない
  // （entries にも phases にも入らない。判定側が結果だけ外す）。
  const foreign = await own.read({
    ...input,
    exposure: {
      ...exposure,
      items: [{ ...exposure.items[0]!, entryId: entryId + "-foreign" }],
    },
  });
  expect(foreign).toMatchObject({
    kind: "ok",
    now: { entries: [], phases: [] },
  });

  // These primary keys are unique within a DB, so identical IDs need a second workspace.
  const other = await openFixture((db) =>
    seedProject(db, otherProject, "", "story", 40),
  );
  const otherResult = await other.read({ ...input, projectId: otherProject });
  expect(otherResult).toMatchObject({
    kind: "ok",
    current: currentVersions(["40", "40", "40", "40"]),
    now: {
      entries: [{ id: entryId, version: 40 }],
      phases: [{ id: phaseId, version: 40 }],
      resolutionMode: { kind: "resolved", mode: "story" },
      sceneTimeIndex: { readingOrder: new Map([[sceneId, 0]]) },
    },
  });

  await writeFixture(own.file, (db) => {
    db.prepare("UPDATE codex_entries SET version = ? WHERE id = ?").run(
      3,
      entryId,
    );
    db.prepare("UPDATE tree_nodes SET archived_at = ? WHERE id = ?").run(
      "2026-12-07T10:00:00Z",
      sceneId,
    );
    db.prepare("DELETE FROM codex_detail_definitions WHERE id = ?").run(defId);
  });
  expect(await own.read(input)).toMatchObject({
    kind: "ok",
    current: currentVersions([null, "3", null, null]),
    now: {
      entries: [{ id: entryId, version: 3 }],
      sceneTimeIndex: { readingOrder: new Map() },
    },
  });
  await writeFixture(own.file, (db) => {
    db.prepare("DELETE FROM codex_entries WHERE id = ?").run(entryId);
  });
  expect(
    await own.read({ ...input, exposure: { ...exposure, items: [] } }),
  ).toMatchObject({
    kind: "ok",
    current: currentVersions([null, null, null, null]),
    now: { entries: [], phases: [] },
  });
}, 30_000);

it("Native は削除した露出項目のゴミ箱の可視性を再開判定に渡す", async () => {
  const cases = [
    ["hidden", ownProject, { contextMode: "hidden" }, "blocked_hidden"],
    ["visible", ownProject, { contextMode: "always" }, "strip"],
    [
      "phase-hidden",
      ownProject,
      {
        contextMode: "always",
        phases: [{ contextModeOverride: "hidden", contentOverride: body }],
      },
      "blocked_hidden",
    ],
    ["malformed", ownProject, null, "strip"],
    // 別 project のゴミ箱の行は影響しない（fixture の `-foreign` の項目と ID が重ならない名前にする）。
    ["elsewhere-trash", otherProject, { contextMode: "hidden" }, "strip"],
  ] as const;
  const own = await openFixture((db) => {
    seedProject(db, ownProject, "", "reading", 2);
    seedProject(db, otherProject, "-foreign", "story", 7);
    const insert = db.prepare(
      "INSERT INTO codex_entries (id, project_id, context_mode, summary, content, version) VALUES (?, ?, 'always', ?, ?, 2)",
    );
    for (const [suffix] of cases) {
      insert.run(`${entryId}-${suffix}`, ownProject, privateText, body);
    }
  });
  await writeFixture(own.file, (db) => {
    const remove = db.prepare("DELETE FROM codex_entries WHERE id = ?");
    const trash = db.prepare(
      `INSERT INTO trash_items
        (id, project_id, kind, sub_kind, payload, preview_text, preview_meta, char_count, deleted_at)
        VALUES (?, ?, 'structure-item', 'codex-entry', ?, ?, ?, 0, '2026-12-07T10:00:00Z')`,
    );
    for (const [suffix, projectId, visibility] of cases) {
      const originalId = `${entryId}-${suffix}`;
      remove.run(originalId);
      const payload = visibility
        ? JSON.stringify({
            originalId,
            name: privateText,
            body,
            summary: privateText,
            ...visibility,
          })
        : `{"originalId":${JSON.stringify(originalId)},"contextMode":"hidden",`;
      trash.run(
        `trash-${suffix}`,
        projectId,
        payload,
        privateText,
        JSON.stringify({ name: privateText }),
      );
    }
  });

  for (const [suffix, , , kind] of cases) {
    const id = `${entryId}-${suffix}`;
    const saved: ResumeExposure = {
      ...exposure,
      items: [
        {
          entryId: id,
          entryVersion: 2,
          appliedPhases: [],
          released: false,
          source: "tool",
          toolCallId: suffix,
        },
      ],
    };
    const result = await own.read({
      projectId: ownProject,
      exposure: saved,
      basis: [],
    });
    expect(result).toMatchObject({
      kind: "ok",
      now: {
        entries: [],
        phases: [],
        trashedHiddenEntryIds: new Set(kind === "blocked_hidden" ? [id] : []),
      },
    });
    if (result.kind === "ok") {
      // この fixture は削除の記録（entry.delete）を書かないので、ゴミ箱の行が
      // あっても記録の無い項目のまま残る。
      expect(result.missingWithoutRecord).toEqual(new Set([id]));
      expect(judgeResume(saved, result.now)).toEqual(
        kind === "strip" ? { kind, toolCallIds: [suffix] } : { kind },
      );
    }
  }
}, 30_000);

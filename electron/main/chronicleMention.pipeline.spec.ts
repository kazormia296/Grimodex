// @vitest-environment happy-dom
import {
  constants,
  copyFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { NAPI_COMMANDS, type NapiBackendLike } from "../shared/ipcContract.js";
import { bindRendererAuthorityForIpc } from "./ipc.js";
import type { NarrativeFreshnessBackendLike } from "./narrativeFreshness.js";
import type { NarrativeMaintenanceBackendLike } from "./narrativeMaintenance.js";
import {
  openSqliteInChildProcess,
  type SqliteChildDb,
} from "./sqliteChildProcess.testSupport.js";

vi.mock("@grimodex/scan-contract", () =>
  vi.importActual("../../packages/scan-contract/src/index.ts"),
);
vi.mock("electron", () => ({ BrowserWindow: {}, dialog: {}, ipcMain: {} }));
vi.mock("./windows.js", () => ({}));
const send = vi.hoisted(() => vi.fn());
vi.mock("@/features/chat/chatApi", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  sendChatMessageWithThinking: send,
}));
vi.mock(
  "@/application/narrative-extraction/aiTasks/narrativeAiTaskGuard",
  () => ({ blockNarrativeAiTask: () => false }),
);
const usage = vi.hoisted(() => vi.fn());
vi.mock("@/features/ai-usage/recordAiUsage", () => ({ recordAiUsage: usage }));
vi.mock("@/features/chat/modelRouting", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveRoleSendOverride: () => ({ provider: "openai", model: "test" }),
}));

const renderer = (path: string) => import(/* @vite-ignore */ path);

it("今の名前で送った文の ID から作った出来事を実 Native で承認する", async () => {
  await extractAndApprove("single");
});

const cases = [
  ["same", "今の名前と同じ言及"],
  ["renamed", "名前が変わった言及"],
  ["sentence", "空になった言及だけの文"],
  ["window", "空になった言及だけの窓"],
] as const;

it.each(cases)(
  "%s: %s を含む抽出の両場面で承認した出来事を索引の材料に使える",
  async (mode) => {
    await extractAndApprove(mode);
  },
);

const sentKind = "chronicle.sent-mentions@1";
const hiddenName = "非公開名の目印";
const hiddenLabel = "写しの目印";
const hiddenId = "codex-hidden-marker";

it("空で送った言及の記録に名前や項目の ID を残さず、記録を画面や AI に出さない", async () => {
  await extractAndApprove("private");
});

it("送った言及を改名・項目削除・控えの復元後にも照合し、作品削除で消す", async () => {
  await extractAndApprove("retained");
});

async function checkPrivateColumns(
  db: SqliteChildDb,
  before: ReadonlyMap<unknown, unknown>,
) {
  const tables = await db
    .prepare(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND
       (name GLOB 'narrative_extraction_*' OR name GLOB 'ai_audit_*')`,
    )
    .all();
  const checked = new Set<string>();
  const matches: string[] = [];
  for (const { name } of tables) {
    const table = String(name);
    const rows = await db
      .prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`)
      .all();
    if (rows.length) checked.add(table);
    for (const row of rows) {
      for (const [column, value] of Object.entries(row)) {
        const text =
          value instanceof Uint8Array
            ? new TextDecoder().decode(value)
            : String(value);
        const snapshot =
          row.artifact_kind === "source.snapshot@1" &&
          column === "payload_json";
        if (snapshot) expect(text).toContain(hiddenLabel);
        // 抽出前に完了した保守の入力には項目の識別子がある。変更も検出する。
        if (
          table === "narrative_extraction_runs" &&
          column === "spec_json" &&
          before.has(row.id)
        ) {
          expect(value).toEqual(before.get(row.id));
          continue;
        }
        if (
          text.includes(hiddenName) ||
          text.includes(hiddenId) ||
          (!snapshot && text.includes(hiddenLabel))
        ) {
          matches.push(`${table}.${column}`);
        }
        if (table.startsWith("ai_audit_")) expect(text).not.toContain(sentKind);
      }
    }
  }
  expect(checked).toContain("narrative_extraction_artifacts");
  expect(checked).toContain("narrative_extraction_stage_receipts");
  expect(checked).toContain("ai_audit_events");
  expect(matches).toEqual([]);
}

async function extractAndApprove(
  mode: "single" | "private" | "retained" | (typeof cases)[number][0],
) {
  const { Backend } = createRequire(import.meta.url)(
    "../native/grimodex-node/grimodex-node.node",
  ) as {
    Backend: new (appData: string) => NapiBackendLike &
      NarrativeFreshnessBackendLike &
      Pick<NarrativeMaintenanceBackendLike, "runNarrativeMaintenanceCycle"> & {
        discoverNarrativeMaintenanceWork(reason: string): Promise<string>;
      };
  };
  const root = realpathSync(mkdtempSync(join(tmpdir(), "chronicle-mention-")));
  const backend = new Backend(root);
  const projectId = "default-project";
  const workspacePath = join(root, "workspace");
  const sceneIds = mode === "single" ? ["bell"] : ["bell", "gate"];
  send.mockClear();
  try {
    await backend.openWorkspace(workspacePath);
    const run = (cmd: string, args: Record<string, unknown>) =>
      NAPI_COMMANDS[cmd].run(backend, args, {} as never);
    vi.stubGlobal("grimodex", {
      invoke: async (cmd: string, args: Record<string, unknown>) => ({
        ok: true,
        value: await run(cmd, args),
      }),
      listen: vi.fn(async () => vi.fn()),
    });
    const { sceneBody, mention, extractionReply } = await renderer(
      "@/application/narrative-extraction/mentionExtraction.testSupport",
    );
    await backend.retryNarrativeLegacyBackfill!({ projectId });
    // 抽出前と控えの復元後に、通常の保守で索引に必要な切替を済ませる。
    const prepareIndex = async () => {
      await backend.runNarrativeFreshnessCycle!();
      const { pages, workspaceBinding } = JSON.parse(
        await backend.discoverNarrativeMaintenanceWork("before-cutover"),
      );
      await backend.runNarrativeMaintenanceCycle!({
        work: pages[0].work,
        wakeProjectIds: [],
        workspaceBinding,
      });
      const cycle = await backend.runNarrativeFreshnessCycle!();
      expect(cycle && JSON.parse(cycle).cutoverNotReady).not.toBe(true);
    };
    if (mode !== "single") await prepareIndex();
    const name = mode === "private" ? hiddenName : "梓";
    const entryId = mode === "private" ? hiddenId : "item-maple";
    await run(
      "codex_create",
      bindRendererAuthorityForIpc(
        "codex_create",
        {
          payload: {
            projectId,
            sessionId: "session",
            requestId: "codex",
            eventUid: "codex",
            origin: "human",
            entryId,
            typeSlug: "character",
            name,
            contextMode: mode === "private" ? "hidden" : "always",
            surface: "manual",
            authorshipSpans: [],
            canonicalPayload: { type: "character", name, parentId: null },
          },
        },
        1,
      ),
    );
    const bell = () => {
      if (mode === "private")
        return sceneBody(
          [mention(hiddenLabel, "codex", hiddenId)],
          ["鐘が鳴る。"],
        );
      if (mode === "sentence")
        return sceneBody([mention("楓", "codex", "missing")], ["鐘が鳴る。"]);
      if (mode === "window") {
        // 最初の窓の右の文脈も言及だけにする。
        return sceneBody(
          [mention("楓".repeat(5800), "codex", "missing")],
          [mention("葉".repeat(240), "codex", "missing")],
          ["鐘が鳴る。"],
        );
      }
      return sceneBody([
        mention(mode === "same" ? "梓" : "楓"),
        "の鐘が鳴る。",
      ]);
    };
    for (const [index, sceneId] of sceneIds.entries()) {
      await run(
        "tree_node_create",
        bindRendererAuthorityForIpc(
          "tree_node_create",
          {
            payload: {
              projectId,
              requestId: `create-${sceneId}`,
              eventUid: `event-${sceneId}`,
              sessionId: "session",
              origin: "human",
              id: sceneId,
              parentId: null,
              nodeType: "scene",
              title: index ? "門" : "鐘",
              sortOrder: `a${index}`,
              content: index ? sceneBody(["門が開く。"]) : bell(),
            },
          },
          1,
        ),
      );
    }
    if (mode !== "single") {
      for (const sceneId of sceneIds) {
        const { binding } = (await run("narrative_scene_scope_read", {
          expectedWorkspacePath: workspacePath,
          projectId,
          sceneId,
        })) as {
          binding: {
            version: number;
            schemaVersion: number;
            queryIdentity: Record<string, unknown>;
            materialConstraint: unknown;
            knowledgeHolder: unknown;
            audience: unknown;
          };
        };
        const exact = (ref: string) => ({ kind: "exact", ref });
        await run("narrative_scene_scope_update", {
          expectedWorkspacePath: workspacePath,
          payload: {
            projectId,
            sceneId,
            requestId: crypto.randomUUID(),
            sessionId: "session",
            eventUid: crypto.randomUUID(),
            baseVersion: binding.version,
            updatedAt: new Date().toISOString(),
            scope: {
              schemaVersion: binding.schemaVersion,
              compatibilityMarker: "explicit",
              queryIdentity: {
                ...binding.queryIdentity,
                timeline: exact("timeline:main"),
                worldline: exact("worldline:prime"),
                narrativeLayer: exact("layer:manuscript"),
              },
              materialConstraint: binding.materialConstraint,
              knowledgeHolder: binding.knowledgeHolder,
              audience: binding.audience,
            },
          },
        });
      }
      await backend.runNarrativeFreshnessCycle!();
    }
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { useWorkspaceStore } = await renderer("@/features/workspace/store");
    useWorkspaceStore.setState({ activeWorkspacePath: workspacePath });
    setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
    const { loadProjectNarrativeSourceRows } = await renderer(
      "@/features/tree/api",
    );
    const rows = await loadProjectNarrativeSourceRows(projectId, sceneIds);
    const { buildNarrativeCorpusSnapshot } = await renderer(
      "@/features/narrative-extraction/source/buildSnapshot",
    );
    const built = await buildNarrativeCorpusSnapshot({
      snapshotId: "snapshot-bell",
      language: "ja",
      origin: { kind: "grimodex-project", projectId },
      documents: sceneIds.map((sceneId, orderIndex) => {
        const row = rows[orderIndex];
        return {
          sourceKey: `project:scene:${sceneId}`,
          parentSourceKey: null,
          title: row.title,
          orderIndex,
          proseMirrorJson: row.content,
          origin: {
            kind: "project-node",
            projectId,
            nodeId: sceneId,
            sourceVersion: row.version,
            sourceUpdatedAt: row.updatedAt,
            sourceUri: null,
          },
        };
      }),
      omissions: [],
      createdAt: rows[0].updatedAt,
    });
    expect(built.ok).toBe(true);
    const audit = await renderer("@/features/ai-audit/api");
    send.mockImplementation(async (messages, context) => {
      const prompt = messages.at(-1).content;
      expect([
        "narrative_observation_extract",
        "narrative_event_synthesize",
      ]).toContain(context.pathId);
      const gate = mode !== "single" && prompt.includes("門が開く。");
      const request = JSON.stringify(messages);
      for (const marker of [sentKind, hiddenName, hiddenLabel, hiddenId])
        expect(request).not.toContain(marker);
      if (
        !gate &&
        (mode === "sentence" || mode === "window" || mode === "private")
      ) {
        expect(prompt).toContain("鐘が鳴る。");
        if (context.pathId === "narrative_observation_extract") {
          expect(prompt.match(/"evidenceRef":/gu)).toHaveLength(1);
          expect(prompt).toContain('"text":""}');
        }
      } else if (!gate) {
        expect(prompt).toContain("@梓の鐘が鳴る。");
      }
      const reply =
        mode === "single"
          ? extractionReply(prompt)
          : extractionReply(prompt).replace('"major"', '"scene-level"');
      const text = gate
        ? reply.replaceAll("鐘が鳴る", "門が開く").replace("鐘の音", "開門")
        : reply;
      const metadata = {
        ...context.metadata,
        ...(await context.onResolvedRouteMetadata(
          {
            provider: "openai",
            model: "test",
            apiVariant: null,
            endpointId: null,
            endpointOrigin: null,
            authority: "renderer-settings-snapshot",
            transportResolutionLimitations: [],
          },
          {},
        )),
      };
      const handle = await audit.beginAiAuditExecution({
        ...context,
        metadata,
        request: { messages },
      });
      await audit.markAiAuditDispatched(handle);
      const terminal = await context.onTerminalMetadata(text, metadata);
      await audit.completeAiAuditExecution(handle, {
        response: { text },
        metadata: { ...metadata, ...terminal },
      });
      await context.onAuditCompleted(terminal);
      return { text };
    });
    const { runChronicleExtractionCoordinator } = await renderer(
      "@/application/narrative-extraction/extractionCoordinator",
    );
    const withDb = async <T>(fn: (db: SqliteChildDb) => Promise<T>) => {
      const db = await openSqliteInChildProcess(
        join(workspacePath, "grimodex.db"),
      );
      try {
        return await fn(db);
      } finally {
        await db.close();
      }
    };
    const beforeExtraction = new Map<unknown, unknown>();
    if (mode === "private") {
      const prior = await withDb((db) =>
        db
          .prepare(
            "SELECT id, spec_json FROM narrative_extraction_runs WHERE surface_path_id <> 'chronicle.extract'",
          )
          .all(),
      );
      for (const row of prior) beforeExtraction.set(row.id, row.spec_json);
    }
    usage.mockClear();
    const result = await runChronicleExtractionCoordinator(
      {
        projectId,
        sceneIds,
        folderId: "folder-bell",
        language: "ja",
        authority: {
          projectId,
          currentProjectId: () => projectId,
          workspacePath,
          workspaceOpenRevision: 1,
        },
      },
      {
        useAi: true,
        buildSnapshot: async () => ({
          ...built,
          scopeAuthorityDocuments: [],
          flush: { status: "already-clean", blockedDocuments: [] },
        }),
      },
    );
    const review = () =>
      backend.narrativeExtractionGetRunReviewBundle({
        projectId,
        runId: result.runId,
      });
    const bundle = await review();
    for (const marker of [sentKind, hiddenName, hiddenId])
      expect(bundle).not.toContain(marker);
    const { stageReceipts } = JSON.parse(bundle);
    if (mode === "window") {
      expect(
        stageReceipts.filter(
          (r: { terminalStatus: string }) => r.terminalStatus === "skipped",
        ),
      ).toHaveLength(1);
    }
    expect(send).toHaveBeenCalledTimes(sceneIds.length * 2);
    expect(result.savedProposals).toHaveLength(sceneIds.length);
    const targets = result.savedProposals.map(
      ({
        proposalId,
        revisionId,
      }: {
        proposalId: string;
        revisionId: string;
      }) => ({ proposalId, revisionId }),
    );
    if (mode !== "single") {
      // 確認画面の一括承認と同じ command で承認する。
      const approved = (await run(
        "narrative_extraction_chronicle_bulk_approve",
        { payload: { projectId, runId: result.runId, targets } },
      )) as { approved: unknown[] };
      expect(approved).toMatchObject({ skipped: [], failed: [] });
      expect(approved.approved).toHaveLength(sceneIds.length);
    }
    for (const { proposalId, revisionId } of mode === "single" ? targets : []) {
      expect(
        await run("narrative_extraction_append_human_decision", {
          payload: {
            projectId,
            runId: result.runId,
            proposalId,
            revisionId,
            decision: "approved",
          },
        }),
      ).toMatchObject({ status: "approved" });
    }
    if (mode === "single") return;
    await backend.runNarrativeFreshnessCycle!();
    const scenePage = async (sceneId: string) => {
      const wire = await backend.narrativeExtractionListSceneProposals!({
        projectId,
        sceneId,
      });
      for (const marker of [sentKind, hiddenName, hiddenLabel, hiddenId])
        expect(wire).not.toContain(marker);
      return JSON.parse(wire);
    };
    for (const sceneId of sceneIds) {
      const page = await scenePage(sceneId);
      expect(page.items).toHaveLength(1);
      const [item] = page.items;
      expect(item.reviewState).toBe("approved");
      expect(item.otherSceneIds).toEqual([]);
      expect
        .soft(item.relatedUse, sceneId)
        .toEqual({ likely: true, reasons: [] });
    }

    const records = () =>
      withDb((db) =>
        db
          .prepare(
            `SELECT * FROM narrative_extraction_artifacts WHERE artifact_kind = ? ORDER BY id`,
          )
          .all(sentKind),
      );
    const original = await records();
    if (mode === "same") {
      expect(original).toEqual([]);
      return;
    }
    if (mode === "private") {
      expect(usage).toHaveBeenCalled();
      for (const marker of [sentKind, hiddenName, hiddenLabel, hiddenId])
        expect(JSON.stringify(usage.mock.calls)).not.toContain(marker);
      await withDb((db) => checkPrivateColumns(db, beforeExtraction));
    }
    const renamed = mode === "renamed" || mode === "retained";
    expect.soft(original).toHaveLength(renamed ? 2 : 1);
    for (const row of original) {
      const payload = JSON.parse(String(row.payload_json));
      expect(payload.mentions.length).toBeGreaterThan(0);
      for (const mention of payload.mentions) {
        expect(mention).toEqual({
          stageExecutionId: expect.any(String),
          documentRef: built.snapshot.documents[0].ref,
          start: expect.any(Number),
          end: expect.any(Number),
          text: renamed ? "@梓" : "",
        });
        expect(stageReceipts).toContainEqual(
          expect.objectContaining({
            stageExecution: expect.objectContaining({
              stageExecutionId: mention.stageExecutionId,
              taskId: row.task_id,
              attemptId: row.attempt_id,
            }),
          }),
        );
      }
    }
    if (mode === "private") {
      await withDb((db) =>
        db
          .prepare(
            `UPDATE narrative_extraction_artifacts SET payload_json = '{"mentions":[]}' WHERE artifact_kind = ?`,
          )
          .run(sentKind),
      );
      const error = await review().then(
        () => "",
        (e: unknown) => String(e),
      );
      expect(error).toContain("NEX_CHRONICLE_RESUME_ARTIFACT_INCONSISTENT");
      for (const marker of [hiddenName, hiddenLabel, hiddenId])
        expect(error).not.toContain(marker);
    }
    if (mode !== "retained") return;
    const write = (cmd: string, fields: Record<string, unknown>) =>
      run(
        cmd,
        bindRendererAuthorityForIpc(
          cmd,
          {
            payload: {
              projectId,
              requestId: crypto.randomUUID(),
              eventUid: crypto.randomUUID(),
              sessionId: "session",
              origin: "human",
              ...fields,
            },
          },
          1,
        ),
      );
    const entryVersion = async (expected: string) => {
      const row = await withDb((db) =>
        db
          .prepare("SELECT name, version FROM codex_entries WHERE id = ?")
          .get(entryId),
      );
      expect(row?.name).toBe(expected);
      return row?.version;
    };
    const checkRetained = async () => {
      expect(await records()).toEqual(original);
      const { items } = await scenePage("bell");
      expect(items[0].relatedUse).toEqual({ likely: true, reasons: [] });
    };
    await write("codex_update", {
      entryId,
      surface: "manual",
      baseVersion: await entryVersion("梓"),
      name: "桜",
      canonicalPayload: { fields: ["name"] },
    });
    await checkRetained();
    await write("codex_delete", {
      entryId,
      surface: "manual",
      baseVersion: await entryVersion("桜"),
      canonicalPayload: { name: "桜", type: "character" },
    });
    expect(
      await withDb((db) =>
        db.prepare("SELECT id FROM codex_entries WHERE id = ?").get(entryId),
      ),
    ).toBeUndefined();
    await checkRetained();

    const backups = async () =>
      JSON.parse(await backend.listBackups!()) as { fileName: string }[];
    const before = new Set((await backups()).map((b) => b.fileName));
    const settings = JSON.parse(await backend.getGlobalSettings());
    await backend.saveGlobalSettings({
      ...settings,
      userPreferences: {
        ...settings.userPreferences,
        "data.autoBackup": "true",
        "data.backupInterval": "0",
      },
    });
    const backup = await vi.waitFor(
      async () => {
        await backend.openWorkspace(workspacePath);
        const created = (await backups()).find((b) => !before.has(b.fileName));
        if (!created) throw new Error("控えがまだありません");
        return created;
      },
      { timeout: 30_000, interval: 100 },
    );
    await write("project_delete", {});
    expect(await records()).toHaveLength(0);
    expect(
      JSON.parse(await backend.restoreBackup!(backup.fileName)).status,
    ).toBe("restored");
    await prepareIndex();
    await checkRetained();

    // 行自体の指紋も作り直し、依頼文との不一致を検出することを確かめる。
    const { digestStableJson } = await renderer(
      "@/features/narrative-extraction/source/digest",
    );
    const observation = original.find((row) =>
      stageReceipts.some(
        (r: { stageExecution: { taskId: string; stageId: string } }) =>
          r.stageExecution.taskId === row.task_id &&
          r.stageExecution.stageId === "narrative_observation_extract",
      ),
    );
    expect(observation).toBeDefined();
    const changed = JSON.parse(String(observation!.payload_json));
    changed.mentions[0].text = "@桜";
    const digest = await digestStableJson(changed);
    await withDb((db) =>
      db
        .prepare(
          `UPDATE narrative_extraction_artifacts SET payload_json = ?, payload_digest = ? WHERE id = ?`,
        )
        .run(JSON.stringify(changed), digest, observation!.id),
    );
    expect((await scenePage("bell")).items[0].relatedUse.reasons).toContain(
      "material-unavailable",
    );
    await withDb((db) =>
      db
        .prepare(`DELETE FROM narrative_extraction_artifacts WHERE id = ?`)
        .run(observation!.id),
    );
    expect((await scenePage("bell")).items[0].relatedUse.reasons).toContain(
      "material-unavailable",
    );
  } finally {
    vi.unstubAllGlobals();
    const closed = JSON.parse(await backend.shutdownWorkspaceLifecycle!());
    expect(closed.status).toBe("closed");
    try {
      const dir = process.env.GRIMODEX_CHRONICLE_MENTION_DB_DIR;
      if (
        dir &&
        mode !== "single" &&
        mode !== "private" &&
        mode !== "retained"
      ) {
        copyFileSync(
          join(workspacePath, "grimodex.db"),
          join(dir, `${mode}.db`),
          constants.COPYFILE_EXCL,
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

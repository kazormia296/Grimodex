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
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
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

async function extractAndApprove(mode: "single" | (typeof cases)[number][0]) {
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
    if (mode !== "single") {
      // 通常の保守で索引の準備に必要な切替を抽出前に済ませる。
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
    }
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
            entryId: "item-maple",
            typeSlug: "character",
            name: "梓",
            contextMode: "always",
            surface: "manual",
            authorshipSpans: [],
            canonicalPayload: { type: "character", name: "梓", parentId: null },
          },
        },
        1,
      ),
    );
    const bell = () => {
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
      if (!gate && (mode === "sentence" || mode === "window")) {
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
    if (mode === "window") {
      const { stageReceipts } = JSON.parse(
        await backend.narrativeExtractionGetRunReviewBundle({
          projectId,
          runId: result.runId,
        }),
      );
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
    for (const sceneId of sceneIds) {
      const page = JSON.parse(
        await backend.narrativeExtractionListSceneProposals!({
          projectId,
          sceneId,
        }),
      );
      expect(page.items).toHaveLength(1);
      const [item] = page.items;
      expect(item.reviewState).toBe("approved");
      expect(item.otherSceneIds).toEqual([]);
      expect
        .soft(item.relatedUse, sceneId)
        .toEqual({ likely: true, reasons: [] });
    }
  } finally {
    vi.unstubAllGlobals();
    const closed = JSON.parse(await backend.shutdownWorkspaceLifecycle!());
    expect(closed.status).toBe("closed");
    try {
      const dir = process.env.GRIMODEX_CHRONICLE_MENTION_DB_DIR;
      if (dir && mode !== "single") {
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

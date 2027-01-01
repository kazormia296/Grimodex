// @vitest-environment happy-dom
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { NAPI_COMMANDS, type NapiBackendLike } from "../shared/ipcContract.js";
import { bindRendererAuthorityForIpc } from "./ipc.js";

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
  const { Backend } = createRequire(import.meta.url)(
    "../native/grimodex-node/grimodex-node.node",
  ) as { Backend: new (appData: string) => NapiBackendLike };
  const root = realpathSync(mkdtempSync(join(tmpdir(), "chronicle-mention-")));
  const backend = new Backend(root);
  const projectId = "default-project";
  const workspacePath = join(root, "workspace");
  const sceneId = "bell";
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
    const content = sceneBody([mention("楓"), "の鐘が鳴る。"]);
    await run(
      "tree_node_create",
      bindRendererAuthorityForIpc(
        "tree_node_create",
        {
          payload: {
            projectId,
            requestId: "create",
            eventUid: "event",
            sessionId: "session",
            origin: "human",
            id: sceneId,
            parentId: null,
            nodeType: "scene",
            title: "鐘",
            sortOrder: "a0",
            content,
          },
        },
        1,
      ),
    );
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { useWorkspaceStore } = await renderer("@/features/workspace/store");
    useWorkspaceStore.setState({ activeWorkspacePath: workspacePath });
    setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
    const { loadProjectNarrativeSourceRows } = await renderer(
      "@/features/tree/api",
    );
    const [row] = await loadProjectNarrativeSourceRows(projectId, [sceneId]);
    const { buildNarrativeCorpusSnapshot } = await renderer(
      "@/features/narrative-extraction/source/buildSnapshot",
    );
    const built = await buildNarrativeCorpusSnapshot({
      snapshotId: "snapshot-bell",
      language: "ja",
      origin: { kind: "grimodex-project", projectId },
      documents: [
        {
          sourceKey: `project:scene:${sceneId}`,
          parentSourceKey: null,
          title: row.title,
          orderIndex: 0,
          proseMirrorJson: row.content,
          origin: {
            kind: "project-node",
            projectId,
            nodeId: sceneId,
            sourceVersion: row.version,
            sourceUpdatedAt: row.updatedAt,
            sourceUri: null,
          },
        },
      ],
      omissions: [],
      createdAt: row.updatedAt,
    });
    expect(built.ok).toBe(true);
    const audit = await renderer("@/features/ai-audit/api");
    send.mockImplementation(async (messages, context) => {
      const prompt = messages.at(-1).content;
      expect(prompt).toContain("@梓の鐘が鳴る。");
      const text = extractionReply(prompt);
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
        sceneIds: [sceneId],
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
    expect(result.savedProposals).toHaveLength(1);
    const { proposalId, revisionId } = result.savedProposals[0];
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
  } finally {
    vi.unstubAllGlobals();
    await backend.shutdownWorkspaceLifecycle?.();
    rmSync(root, { recursive: true, force: true });
  }
});

// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
vi.mock("sonner", () => ({ toast: { warning: vi.fn() } }));
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import * as audit from "@/features/ai-audit/api";
import { checkSendExclusions } from "@/features/ai-context/sendExclusion";
vi.mock("@/features/ai-context/sendExclusion", { spy: true });
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { useCodexStore } from "@/features/codex/codexStore";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { getEditorExtensions } from "../extensions";
import { useCodexHighlightStore } from "../codexHighlightStore";
import { buildInlineAiContextForSend } from "../inlineAi/inlineAiContext";
import { generateInlineAi } from "../inlineAi/inlineAiApi";
import { generateBeatAlternative } from "./generateBeatAlternative";

vi.mock("@/features/project/api", () => ({
  getProject: async () => ({ language: "ja" }),
}));
vi.mock("@/features/tree/api", () => ({
  getNode: async () => ({ nodeType: "scene" }),
}));
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: async () => [],
}));
vi.mock("@/features/codex/api", async (original) => ({
  ...(await original<typeof import("@/features/codex/api")>()),
  updateCodexEntry: async (_projectId: string, _id: string, patch: object) => {
    entry = { ...entry, ...patch, version: entry.version + 1 };
    return {
      ...entry,
      __writeReceipt: {
        undoJournalId: "fixture",
        maintenanceTransactionId: "tx",
      },
    };
  },
}));
vi.mock("@/db/client", () => ({
  db: { select: () => ({ from: () => ({ where: async () => [entry] }) }) },
}));
vi.mock("@/features/ai-audit/api", () => ({
  snapshotAiAuditWorkspacePath: () => "fixture.gdx",
  beginAiAuditExecution: vi.fn(async (args) => ({
    ...args,
    operationId: "op",
    executionId: crypto.randomUUID(),
    startedAt: 1,
  })),
  markAiAuditDispatched: vi.fn(),
  recordAiAuditPartials: vi.fn(),
  completeAiAuditExecution: vi.fn(),
  cancelAiAuditExecution: vi.fn(),
  failAiAuditExecution: vi.fn(),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));

const key = { kind: "tree", id: "scene", storage: "database" } as const;
const marker = "SUMMARY_ONLY_761";
const name = "リノカ";
const sent: string[] = [];
let entry: {
  id: string;
  name: string;
  summary: string;
  contextMode: string;
  version: number;
  projectId: string;
  type: string;
};
function setMode(contextMode: string) {
  entry = {
    id: "person",
    name,
    summary: marker,
    contextMode,
    version: (entry?.version ?? 0) + 1,
    projectId: "project",
    type: "character",
  };
  useCodexStore.setState({
    entries: [entry] as never,
    completionTargets: [
      { ...entry, type: "character", aliases: null, excludedAliases: null },
    ],
  });
}
let editor: Editor;
beforeEach(() => {
  vi.clearAllMocks();
  sent.length = 0;
  publishCurrentProjectId("project");
  seedWritableProject();
  useWorkspaceStore.setState({
    activeWorkspacePath: "fixture.gdx",
    workspaceSwitchInProgress: false,
  });
  useTreeStore.setState({
    projectId: "project",
    nodes: [makeNodeData({ id: key.id })],
  });
  usePhaseStore.getState().recomputeSceneOrder([makeNodeData({ id: key.id })]);
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openrouter",
      model: "gpt-5.6",
    },
  });
  const listeners = new Map<string, (payload: unknown) => void>();
  vi.stubGlobal("grimodex", {
    shell: "electron",
    listen(event: string, handler: (payload: unknown) => void) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    async invoke(
      cmd: string,
      args: { streamId: string; messages: { content: string }[] },
    ) {
      if (cmd === "send_inline_ai_stream") {
        sent.push(args.messages.map((m) => m.content).join("\n"));
        listeners.get("inline-ai:stream-error")?.({
          streamId: args.streamId,
          message: "fixture-stop",
        });
      }
      return { ok: true, value: undefined };
    },
  });
  editor = new Editor({
    extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
    content: `<p>${name}が来た。</p>`,
  });
  editor
    .chain()
    .focus("end")
    .insertContent({
      type: "sceneBeat",
      attrs: { id: "b1", beatType: "free", collapsed: false },
      content: [{ type: "text", text: "帰宅する" }],
    })
    .run();
  setMode("mentioned");
  useCodexHighlightStore.setState({ matchedEntryIds: [entry.id] });
});
afterEach(() => {
  editor.destroy();
  vi.unstubAllGlobals();
  publishCurrentProjectId(null);
});
const beat = () => generateBeatAlternative(editor, "b1", key.id, {}, key);
async function inline() {
  const context = await buildInlineAiContextForSend({
    editor,
    projectTitle: "作品",
    sceneTitle: "場面",
    matchedCodexIds: [entry.id],
    codexEntries: [entry],
    projectId: "project",
    sceneId: key.id,
    documentKey: key,
  });
  try {
    await generateInlineAi(
      {
        id: "continue",
        label: "続ける",
        description: "",
        mode: "insert",
        needsSelection: false,
      },
      context,
      vi.fn(),
      undefined,
      "ja",
      key,
    );
  } catch (error) {
    if (
      !(error instanceof Error) ||
      (error.message !== "fixture-stop" &&
        error.name !== "AiVisibilityUnconfirmedError")
    )
      throw error;
  }
}
function hideDuringAudit() {
  vi.mocked(audit.markAiAuditDispatched).mockImplementationOnce(async () => {
    await useCodexStore
      .getState()
      .update(
        entry.id,
        { contextMode: "hidden" },
        { baseVersion: entry.version },
      );
  });
}
it("別案: 本文に出ていない視点の名前も監査中の除外後は送らない", async () => {
  useCodexHighlightStore.setState({ matchedEntryIds: [] });
  useTreeStore.setState({
    nodes: [makeNodeData({ id: key.id, povCharacterId: entry.id })],
  });
  editor.commands.setContent("<p>雨が降る。</p>");
  editor
    .chain()
    .focus("end")
    .insertContent({
      type: "sceneBeat",
      attrs: { id: "b1", beatType: "free" },
      content: [{ type: "text", text: "帰宅する" }],
    })
    .run();
  expect(editor.getText()).not.toContain(name);
  hideDuringAudit();
  await beat();
  expect(useCodexStore.getState().completionTargets[0].contextMode).toBe(
    "hidden",
  );
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toContain(name);
  expect(sent[0]).toContain("帰宅する");
  expect(audit.cancelAiAuditExecution).toHaveBeenCalledOnce();
});
for (const [label, run] of [
  ["別案", beat],
  ["インライン", inline],
] as const) {
  it(`${label}: 公開中は概要が届く`, async () => {
    await run();
    expect(sent[0]).toContain(marker);
    expect(toast.warning).not.toHaveBeenCalled();
    expect(checkSendExclusions).toHaveBeenCalledTimes(2);
    const [first, last] =
      vi.mocked(checkSendExclusions).mock.invocationCallOrder;
    expect(first).toBeLessThan(
      vi.mocked(audit.beginAiAuditExecution).mock.invocationCallOrder[0],
    );
    expect(last).toBeGreaterThan(
      vi.mocked(audit.markAiAuditDispatched).mock.invocationCallOrder[0],
    );
  });
  it(`${label}: 既に hidden なら自動検出の概要なし`, async () => {
    setMode("hidden");
    await run();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain(marker);
  });
  it(`${label}: 手動のみの概要は従来どおり送る`, async () => {
    setMode("suppress");
    await run();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(marker);
  });
  it(`${label}: 監査の待ちで hidden になったら、古い概要を IPC へ渡さない`, async () => {
    hideDuringAudit();
    await run();
    expect(sent).toHaveLength(1);
    expect(audit.markAiAuditDispatched).toHaveBeenCalledTimes(2);
    expect(audit.cancelAiAuditExecution).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({
        metadata: expect.objectContaining({ providerDispatched: false }),
      }),
    );
    const starts = vi.mocked(audit.beginAiAuditExecution).mock.calls;
    expect(starts).toHaveLength(2);
    expect(JSON.stringify(starts[0][0].request)).toContain(marker);
    expect(JSON.stringify(starts[1][0].request)).not.toContain(marker);
    expect(sent[0]).toContain(`${name}が来た。`);
    expect(entry.contextMode).toBe("hidden");
    expect(useCodexStore.getState().completionTargets[0].contextMode).toBe(
      "hidden",
    );
    expect(sent.join("\n")).not.toContain(marker);
    expect(toast.warning).toHaveBeenCalledOnce();
    expect(
      vi.mocked(toast.warning).mock.invocationCallOrder[0],
    ).toBeGreaterThan(
      vi.mocked(checkSendExclusions).mock.invocationCallOrder.at(-1)!,
    );
  });
}

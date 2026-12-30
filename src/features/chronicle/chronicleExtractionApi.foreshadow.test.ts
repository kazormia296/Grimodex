import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reviewChronicleForeshadows } from "@/application/narrative-extraction/chronicleForeshadowReview";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { FORESHADOW_REVIEW_RESPONSE_VERSION } from "@/prompts/reviewPromptVersions";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { startChronicleExtraction } from "./chronicleExtractionApi";
import { resetChronicleExtractionStoreForTests } from "./chronicleExtractionStore";

const { extract, wire, nodes, send, chat } = vi.hoisted(() => ({
  extract: vi.fn(),
  wire: vi.fn(),
  nodes: vi.fn(),
  send: vi.fn(),
  chat: vi.fn(),
}));
vi.mock("@/application/narrative-extraction/chronicleForeshadowReview", {
  spy: true,
});
vi.mock("@/application/narrative-extraction/extractionCoordinator", () => ({
  runChronicleExtractionCoordinator: extract,
}));
vi.mock("@/application/narrative-extraction/artifactRepository", () => ({
  loadInlineJsonArtifact: async () => null,
}));
vi.mock("@/application/narrative-extraction/nativeApi", () => ({
  narrativeExtractionGetRunReviewBundle: async () => ({
    runId: "run",
    projectId: "project",
    proposals: [],
  }),
}));
vi.mock("@/application/narrative-extraction/runRepository", () => ({
  getRun: async () => ({ run: { status: "completed", coverageJson: {} } }),
}));
vi.mock("@/features/foreshadow/api", () => ({
  readForeshadowListWithLabelsWire: wire,
}));
vi.mock("@/features/tree/api", () => ({ listNodes: nodes }));
vi.mock("@/features/chat/chatStore", () => ({
  useChatStore: { getState: chat },
}));
vi.mock("@/features/chat/store", () => ({
  useAiSettingsStore: { getState: () => ({ settings: null }) },
}));
vi.mock("@/features/chat/chatApi", () => ({
  sendChatMessageWithThinking: send,
}));
vi.mock("@/features/chat/modelRouting", () => ({
  resolveRoleSendOverride: () => ({}),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock(
  "@/application/narrative-extraction/aiTasks/narrativeAiTaskGuard",
  () => ({
    blockNarrativeAiTask: () => false,
  }),
);

const projectId = "project";
const request = {
  projectId,
  folderId: "folder",
  sceneIds: ["scene"],
  workspacePath: "workspace",
  openRevision: 1,
  authority: {
    projectId,
    currentProjectId: () => projectId,
    workspacePath: "workspace",
    workspaceOpenRevision: 1,
  },
};
const document = {
  origin: { kind: "project-node", projectId, nodeId: "scene" },
  sourceKey: "project:scene:scene",
  title: "場面の題",
  orderIndex: 0,
  canonical: { text: "場面の本文" },
};
const result = {
  runId: "run",
  snapshot: {
    origin: { kind: "grimodex-project", projectId },
    documents: [document],
    language: "ja",
    digest: "sha256:snapshot",
  },
  proposals: [],
  savedProposals: [],
  savedProposalSetId: "set",
};
const bundle = {
  foreshadows: ["mixed", "private", "chat-only", "visible-note"].map((id) => ({
    project_id: projectId,
    id,
    title: `${id}の題`,
    intent: `${id}の意図`,
    notes: "伏線メモ",
  })),
  setups: [
    ["mixed", "hidden-note"],
    ["mixed", "scene"],
    ["private", "hidden-note"],
    ["chat-only", "excluded-note"],
    ["visible-note", "public-note"],
  ].map(([foreshadow_id, scene_id]) => ({
    foreshadow_id,
    scene_id,
    ai_reasoning: "仕掛けの説明",
  })),
};
const tree = [
  { id: "scene", nodeType: "scene", projectId },
  ...["hidden-note", "excluded-note", "public-note"].map((id) => ({
    id,
    projectId,
    nodeType: "note",
    contextMode: id === "hidden-note" ? "hidden" : null,
    content: "ノート本文",
  })),
];

beforeEach(() => {
  vi.resetAllMocks();
  setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 1 });
  extract.mockResolvedValue(result);
  wire.mockResolvedValue(bundle);
  nodes.mockResolvedValue(tree);
  chat.mockReturnValue({
    activeProjectId: projectId,
    activeSessionId: "session",
    excludedAutoEntryIds: ["excluded-note"],
  });
  send.mockResolvedValue({
    text: JSON.stringify({
      version: FORESHADOW_REVIEW_RESPONSE_VERSION,
      candidates: [],
    }),
  });
});
afterEach(() => {
  resetChronicleExtractionStoreForTests();
  setCurrentWorkspaceIdentity(null);
});

it("年表の抽出完了後に一度だけ、場面と除外されない伏線を送る", async () => {
  const completed = vi.fn();
  extract.mockImplementationOnce(async () => {
    await Promise.resolve();
    completed();
    return result;
  });
  const run = await startChronicleExtraction(request);
  expect(send).toHaveBeenCalledOnce();
  expect(completed).toHaveBeenCalledBefore(send);
  const [[message], audit] = send.mock.calls[0];
  expect(audit).toEqual({ projectId, pathId: "foreshadow_audit_chapter" });
  expect(message.content).toContain("場面の本文");
  expect(message.content).toContain("mixedの題");
  expect(message.content).toContain("visible-noteの意図");
  expect(message.content).not.toMatch(
    /private|chat-only|hidden-note|excluded-note|伏線メモ|仕掛けの説明|ノート本文/,
  );
  expect(run).toEqual({ runId: "run" });
  expect(reviewChronicleForeshadows).toHaveResolvedWith(
    expect.objectContaining({
      ok: true,
      sentForeshadowIds: ["mixed", "visible-note"],
    }),
  );
});

it.each([
  [
    "仕掛け一覧の欠損",
    () => wire.mockResolvedValue({ foreshadows: bundle.foreshadows }),
  ],
  ["仕掛けの読取失敗", () => wire.mockRejectedValue(new Error())],
  [
    "不明な仕掛け先の種別",
    () =>
      nodes.mockResolvedValue(
        tree.map((node) =>
          node.id === "hidden-note" ? { ...node, nodeType: "folder" } : node,
        ),
      ),
  ],
  ["仕掛け先の欠損", () => nodes.mockResolvedValue(tree.slice(0, -1))],
  ["ノートの読取失敗", () => nodes.mockRejectedValue(new Error())],
  [
    "ノート状態の欠損",
    () =>
      nodes.mockResolvedValue(
        tree.map((node) => ({ ...node, contextMode: undefined })),
      ),
  ],
  [
    "会話の除外の欠損",
    () => chat.mockReturnValue({ activeProjectId: projectId }),
  ],
  [
    "再確認時の読取失敗",
    () => wire.mockResolvedValueOnce(bundle).mockRejectedValue(new Error()),
  ],
] as const)("%s では invalid-input で見直しの送信は 0 回", async (_, fail) => {
  fail();
  const run = await startChronicleExtraction(request);
  expect(send).not.toHaveBeenCalled();
  expect(run).toEqual({ runId: "run" });
  expect(reviewChronicleForeshadows).toHaveResolvedWith({
    ok: false,
    reason: "invalid-input",
  });
});

it("送信直前に除外が変われば送らない", async () => {
  nodes
    .mockResolvedValueOnce(tree)
    .mockResolvedValue(
      tree.map((node) => ({ ...node, contextMode: "hidden" })),
    );
  await startChronicleExtraction(request);
  expect(send).not.toHaveBeenCalled();
  expect(reviewChronicleForeshadows).toHaveResolvedWith({
    ok: false,
    reason: "changed",
  });
});

it("見直しの応答待ちに開き直した作業場には利用量を記録しない", async () => {
  send.mockImplementationOnce(async () => {
    setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 2 });
    return { text: "{}" };
  });
  await startChronicleExtraction(request);
  expect(send).toHaveBeenCalledOnce();
  expect(recordAiUsage).not.toHaveBeenCalled();
});

it("見直しの送信失敗で年表の完了結果を変えない", async () => {
  send.mockRejectedValueOnce(new Error());
  await expect(startChronicleExtraction(request)).resolves.toEqual({
    runId: "run",
  });
  expect(reviewChronicleForeshadows).toHaveResolvedWith({
    ok: false,
    reason: "send-failed",
  });
});

it("非 AI の抽出では見直しを始めない", async () => {
  await startChronicleExtraction({ ...request, useAi: false });
  expect(wire).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

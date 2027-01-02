import { beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceStore } from "@/features/workspace/store";

// 送信の準備の間に作品が切り替わっても、監査の記録と使用量は、始めた作品に付く。
const h = vi.hoisted(() => ({
  project: "A",
  send: vi.fn(),
  usageRows: [] as Array<{ projectId: string }>,
}));

vi.mock("@/features/chat/chatApi", () => ({
  sendChatMessageWithThinking: h.send,
}));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));
vi.mock("@/features/license/gate", () => ({ blockIfUnlicensed: () => false }));
vi.mock("@/features/codex/context/codexHiddenFromAi", async (original) => ({
  ...(await original<
    typeof import("@/features/codex/context/codexHiddenFromAi")
  >()),
  listCodexIdsHiddenFromAi: async () => new Set<string>(),
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: () => ({ projectId: h.project, activeSceneId: null }),
  },
}));
// 準備の途中（作品の言語の読み）で切り替わる。
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => {
    h.project = "B";
    return { language: "ja" };
  },
}));
vi.mock("@/db/client", () => ({
  db: {
    insert: () => ({
      values: async (row: { projectId: string }) => {
        h.usageRows.push(row);
      },
    }),
  },
}));

import { inferReadings } from "@/features/codex/codexYomi";
import {
  auditChapter,
  evaluateSetupStrength,
  proposePastSetups,
} from "@/features/foreshadow/api";
import { proposePlotThreads } from "@/features/plot-threads/extractThreadsApi";
import { captureAiOperationAuthority } from "./projectScope";

const scene = {
  sceneId: "s1",
  title: "第一章",
  bodyText: "本文",
  orderIndex: 1,
};

const cases: Array<[string, string, () => Promise<unknown>]> = [
  [
    "読みの推定",
    "codex_yomi",
    () =>
      inferReadings([{ id: "e1", category: "character", surfaces: ["刹那"] }]),
  ],
  [
    "筋の抽出",
    "plot_thread_propose",
    () =>
      proposePlotThreads(
        { scenes: [scene], existingThreads: [] },
        captureAiOperationAuthority(h.project, "plot_thread_propose"),
      ),
  ],
  [
    "伏線の提案",
    "foreshadow_propose_past_setups",
    () =>
      proposePastSetups(
        {
          intent: "意図",
          payoffSceneId: scene.sceneId,
          payoffExcerpt: scene.bodyText,
          pastScenes: [],
          relatedCodex: [],
        },
        captureAiOperationAuthority(
          h.project,
          "foreshadow_propose_past_setups",
        ),
      ),
  ],
  [
    "伏線の評価",
    "foreshadow_evaluate_setup_strength",
    () => {
      const setupId = "setup";
      const marks = [{ type: "foreshadowSetup", attrs: { setupId } }];
      return evaluateSetupStrength(
        {
          setupId,
          sceneId: scene.sceneId,
          content: JSON.stringify({
            type: "doc",
            content: [{ type: "text", text: scene.bodyText, marks }],
          }),
          foreshadowIntent: "意図",
        },
        captureAiOperationAuthority(
          h.project,
          "foreshadow_evaluate_setup_strength",
        ),
      );
    },
  ],
  [
    "伏線の章監査",
    "foreshadow_audit_chapter",
    () =>
      auditChapter(
        {
          chapterId: "chapter",
          scenes: [scene],
          existingForeshadows: [],
          relatedCodex: [],
        },
        captureAiOperationAuthority(h.project, "foreshadow_audit_chapter"),
      ),
  ],
];

describe("送信の準備の間に作品が切り替わった時の、記録の付き先", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({
      activeWorkspacePath: "/workspace",
      workspaceSwitchInProgress: false,
    });
    h.project = "A";
    h.usageRows = [];
    h.send.mockReset();
    h.send.mockResolvedValue({
      text: '{"readings":[{"id":"e1","surface":"刹那","yomi":"せつな"}],"threads":[]}',
      inputTokens: 1,
      outputTokens: 1,
      thinkingBlocks: [],
    });
  });

  it.each(cases)("%s", async (_name, pathId, run) => {
    await run();
    expect(h.project).toBe("B");
    expect(h.send).toHaveBeenCalledTimes(1);
    expect.soft(h.send.mock.calls[0]![1]).toMatchObject({
      projectId: "A",
      pathId,
      expectedWorkspacePath: "/workspace",
      metadata: { operationScopeId: pathId },
    });
    expect(h.usageRows.map((row) => row.projectId)).toEqual(["A"]);
  });
});

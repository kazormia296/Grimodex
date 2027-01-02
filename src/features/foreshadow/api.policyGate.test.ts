import { describe, expect, it, vi, beforeEach } from "vitest";
import type { ChapterAuditRequest } from "./types";

const mockSendChatMessageWithThinking = vi.hoisted(() => vi.fn());
const mockBlockIfPolicyOff = vi.hoisted(() => vi.fn(() => false));

vi.mock("@/features/chat/chatApi", () => ({
  sendChatMessageWithThinking: mockSendChatMessageWithThinking,
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
const getProject = vi.hoisted(() => vi.fn(async () => null));
vi.mock("@/features/project/api", () => ({ getProject }));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: mockBlockIfPolicyOff,
}));

import { proposePastSetups, evaluateSetupStrength, auditChapter } from "./api";
import type { ProposeRequest } from "./api";

const operation = (resourceId: string) => ({
  projectId: "initial-project",
  expectedWorkspacePath: "/workspace",
  operationId: "operation",
  resourceId,
});
const propose = operation("foreshadow_propose_past_setups");
const evaluate = operation("foreshadow_evaluate_setup_strength");
const audit = operation("foreshadow_audit_chapter");

const PROPOSE_REQ: ProposeRequest = {
  intent: "意図",
  payoffSceneId: "scene-9",
  payoffExcerpt: "本文",
  pastScenes: [],
  relatedCodex: [],
};

const EVALUATE_REQ = {
  setupId: "s-1",
  sceneId: "scene-1",
  content: JSON.stringify({
    type: "doc",
    content: [
      {
        type: "text",
        text: "抜粋",
        marks: [{ type: "foreshadowSetup", attrs: { setupId: "s-1" } }],
      },
    ],
  }),
  foreshadowIntent: "意図",
};

const AUDIT_REQ: ChapterAuditRequest = {
  chapterId: "ch-1",
  scenes: [
    { sceneId: "scene-1", title: "第1話", bodyText: "本文。", orderIndex: 0 },
  ],
  existingForeshadows: [],
  relatedCodex: [],
};

describe("foreshadow api — AiPolicy (analysis) gate", () => {
  beforeEach(() => {
    getProject.mockClear();
    mockSendChatMessageWithThinking.mockReset();
    mockSendChatMessageWithThinking.mockResolvedValue({
      text: JSON.stringify({ candidates: [] }),
      thinkingBlocks: [],
    });
    mockBlockIfPolicyOff.mockReset();
    mockBlockIfPolicyOff.mockReturnValue(false);
  });

  it("proposePastSetups: analysis=off なら LLM を呼ばず [] を返す", async () => {
    mockBlockIfPolicyOff.mockReturnValue(true);
    await expect(proposePastSetups(PROPOSE_REQ, propose)).resolves.toEqual([]);
    expect(mockBlockIfPolicyOff).toHaveBeenCalledWith("analysis");
    expect(mockSendChatMessageWithThinking).not.toHaveBeenCalled();
  });

  it("evaluateSetupStrength: analysis=off なら LLM を呼ばず null を返す", async () => {
    mockBlockIfPolicyOff.mockReturnValue(true);
    await expect(
      evaluateSetupStrength(EVALUATE_REQ, evaluate),
    ).resolves.toBeNull();
    expect(mockBlockIfPolicyOff).toHaveBeenCalledWith("analysis");
    expect(mockSendChatMessageWithThinking).not.toHaveBeenCalled();
  });

  it("auditChapter: analysis=off なら LLM を呼ばず [] を返す", async () => {
    mockBlockIfPolicyOff.mockReturnValue(true);
    await expect(auditChapter(AUDIT_REQ, audit)).resolves.toEqual([]);
    expect(mockBlockIfPolicyOff).toHaveBeenCalledWith("analysis");
    expect(mockSendChatMessageWithThinking).not.toHaveBeenCalled();
  });

  it("許可時は 3 関数とも LLM 呼び出しへ進む", async () => {
    await proposePastSetups(PROPOSE_REQ, propose);
    await evaluateSetupStrength(EVALUATE_REQ, evaluate);
    await auditChapter(AUDIT_REQ, audit);
    expect(getProject.mock.calls).toEqual([
      [propose.projectId],
      [evaluate.projectId],
      [audit.projectId],
    ]);
    expect(mockSendChatMessageWithThinking).toHaveBeenCalledTimes(3);
  });
});

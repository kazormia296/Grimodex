import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiOperationAuthority } from "@/features/ai-audit/projectScope";
import { runGenericImportCustomExtractTask } from "./runGenericImportCustomExtractTask";
import { runGenericImportDocumentPartitionTask } from "./runGenericImportDocumentPartitionTask";
import { runGenericImportRoleClassifyTask } from "./runGenericImportRoleClassifyTask";

const mocks = vi.hoisted(() => ({
  send: vi.fn(async (..._args: unknown[]) => ({
    text: "reply",
    inputTokens: 1,
    outputTokens: 1,
  })),
  blocked: vi.fn(() => false),
}));
vi.mock("@/features/chat/chatApi", () => ({
  sendChatMessageWithThinking: mocks.send,
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(async () => undefined),
}));
vi.mock("@/features/chat/modelRouting", () => ({
  resolveRoleSendOverride: () => ({
    model: "m",
    provider: "openai",
    apiVariant: null,
    endpointId: null,
  }),
}));
vi.mock("./narrativeAiTaskGuard", () => ({
  blockNarrativeAiTask: mocks.blocked,
}));

const authority: AiOperationAuthority = {
  projectId: "project-1",
  expectedWorkspacePath: "/workspace",
  resourceId: "ai-import",
  operationId: "operation-1",
};
type Common = {
  language: "ja" | "en";
  authority: AiOperationAuthority;
  canSend: () => boolean;
};
const tasks = [
  [
    "generic_import_role_classify",
    (common: Common) =>
      runGenericImportRoleClassifyTask({ ...common, params: { files: [] } }),
  ],
  [
    "generic_import_document_partition",
    (common: Common) =>
      runGenericImportDocumentPartitionTask({
        ...common,
        params: { path: "a.txt", lineCount: 0, candidates: [] },
      }),
  ],
  [
    "generic_import_custom_extract",
    (common: Common) =>
      runGenericImportCustomExtractTask({
        ...common,
        params: {
          path: "a.txt",
          role: "notes",
          startLine: 1,
          lines: [],
          knownNames: [],
        },
      }),
  ],
] as const;

describe.each(tasks)("%s", (pathId, run) => {
  beforeEach(() => {
    mocks.send.mockClear();
    mocks.blocked.mockReturnValue(false);
  });

  it.each(["ja", "en"] as const)(
    "開始時の作品・作業場で監査し、道具を渡さず 1 回だけ送る（%s）",
    async (language) => {
      await expect(
        run({ language, authority, canSend: () => true }),
      ).resolves.toEqual({ status: "replied", text: "reply", model: "m" });
      expect(mocks.send).toHaveBeenCalledTimes(1);
      const [messages, audit, ...rest] = mocks.send.mock.calls[0]!;
      expect(messages).toHaveLength(1);
      expect(audit).toMatchObject({
        projectId: "project-1",
        expectedWorkspacePath: "/workspace",
        operationId: "operation-1",
        pathId,
      });
      // disableRetry429: the transport must not send the material again.
      expect(rest[11]).toBe(true);
    },
  );

  it("方針・ライセンスで止まる時と、中止・切替の後は送らない", async () => {
    mocks.blocked.mockReturnValue(true);
    await expect(
      run({ language: "ja", authority, canSend: () => true }),
    ).resolves.toEqual({ status: "not-sent" });
    mocks.blocked.mockReturnValue(false);
    await expect(
      run({ language: "ja", authority, canSend: () => false }),
    ).resolves.toEqual({ status: "not-sent" });
    expect(mocks.send).not.toHaveBeenCalled();
  });
});

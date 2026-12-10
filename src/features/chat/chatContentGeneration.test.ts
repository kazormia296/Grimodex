import { beforeEach, expect, it, vi } from "vitest";
import { useTreeStore } from "@/features/tree/treeStore";
import { getProject } from "@/features/project/api";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { generateSynopsisFromContent } from "./chatContentGeneration";

const send = vi.hoisted(() =>
  vi.fn(async () => ({
    blocks: [{ type: "text", content: "概要" }],
    inputTokens: 1,
    outputTokens: 1,
  })),
);
vi.mock("./lazyTransportApi", () => ({
  loadSingleShotTransport: async () => ({ invokeSingleShotChat: send }),
}));
vi.mock("@/features/project/api", () => ({
  getProject: vi.fn(async () => ({ language: "ja" })),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("./contextBuilder", () => ({
  sanitizeSceneContent: (text: string) => text,
}));
vi.mock("./modelRouting", () => ({ resolveRoleSendOverride: () => ({}) }));

beforeEach(() => {
  vi.clearAllMocks();
  useTreeStore.setState({ projectId: "p1" });
});

it.each(["p1", undefined])(
  "概要の言語・監査・使用量は同じ作品に帰属する（指定値 %s）",
  async (checkedProjectId) => {
    const result = generateSynopsisFromContent(
      "項目",
      "本文",
      checkedProjectId,
    );
    useTreeStore.setState({ projectId: "p2" });
    expect(await result).toBe("概要");
    const projectId = checkedProjectId ?? "p2";
    expect(send).toHaveBeenCalledWith(expect.anything(), {
      pathId: "synopsis",
      projectId,
    });
    expect(getProject).toHaveBeenCalledWith(projectId);
    expect(recordAiUsage).toHaveBeenCalledWith(
      expect.objectContaining({ projectId }),
    );
  },
);

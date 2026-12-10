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

it("作品の取得後に保存状態を照合し、画面の同期確認と送信の間に待ちを挟まない", async () => {
  const order: string[] = [];
  vi.mocked(getProject).mockImplementationOnce(async () => {
    order.push("project");
    return undefined;
  });
  send.mockImplementationOnce(async () => {
    order.push("send");
    return { blocks: [], inputTokens: 0, outputTokens: 0 };
  });
  await generateSynopsisFromContent("項目", "本文", "p1", {
    checkSaved: async () => {
      order.push("saved");
      return true;
    },
    canSendNow: () => {
      order.push("current");
      queueMicrotask(() => order.push("next"));
      return true;
    },
  });
  expect(order).toEqual(["project", "saved", "current", "send", "next"]);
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

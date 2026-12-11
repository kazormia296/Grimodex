import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { getPromptCatalog } from "@/prompts";
import { generateSynopsisFromContent } from "./chatContentGeneration";
import * as lazyTransport from "./lazyTransportApi";
import * as transport from "./singleShotTransport";

const { tree, getProject, beginAudit, invoke, recordUsage } = vi.hoisted(
  () => ({
    tree: { projectId: "A" },
    getProject: vi.fn(),
    beginAudit: vi.fn(
      async (input: { projectId: string; pathId: string }) => input,
    ),
    invoke: vi.fn(),
    recordUsage: vi.fn(),
  }),
);
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: { getState: () => tree },
}));
vi.mock("@/features/project/api", () => ({ getProject }));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: recordUsage,
}));
vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: beginAudit,
  markAiAuditDispatched: vi.fn(),
  completeAiAuditExecution: vi.fn(),
}));
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("./contextBuilder", async () => import("./context/sceneContent"));
vi.mock("./modelRouting", () => ({ resolveRoleSendOverride: () => ({}) }));
vi.mock("./store", () => ({
  useAiSettingsStore: { getState: () => ({ settings: null }) },
}));

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

const generate = () => generateSynopsisFromContent("題", "本文", "A");
const response = {
  blocks: [{ type: "text", content: "概要" }],
  stopReason: "end_turn",
  inputTokens: 9,
  outputTokens: 2,
};

async function expectRefused(result: Promise<string>) {
  await expect(result).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
  expect(beginAudit).not.toHaveBeenCalled();
  expect(recordUsage).not.toHaveBeenCalled();
}

describe("generateSynopsisFromContent の作品境界", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    publishCurrentProjectId("A");
    tree.projectId = "A";
    getProject.mockResolvedValue({ id: "A", language: "en" });
    invoke.mockResolvedValue(response);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    publishCurrentProjectId(null);
  });

  it("送信モジュールの読み込み中に A→B なら送信も監査もしない", async () => {
    const loading = gate();
    vi.spyOn(lazyTransport, "loadSingleShotTransport").mockImplementationOnce(
      async () => {
        await loading.wait;
        return transport;
      },
    );
    const result = generate();
    publishCurrentProjectId("B");
    tree.projectId = "B";
    loading.release();
    await expectRefused(result);
    expect(getProject).not.toHaveBeenCalledWith("B");
  });

  it.each(["B", null])(
    "作品行を待つ間に A→%s なら送信も監査もしない",
    async (next) => {
      const reading = gate();
      getProject.mockImplementationOnce(async () => {
        await reading.wait;
        return { id: "A", language: "en" };
      });
      const result = generate();
      await vi.waitFor(() => expect(getProject).toHaveBeenCalledWith("A"));
      publishCurrentProjectId(next);
      reading.release();
      await expectRefused(result);
    },
  );

  it("監査用の正規化で別 ID になる本文は送らない", async () => {
    const owner = " A ";
    publishCurrentProjectId(owner);
    tree.projectId = owner;
    getProject.mockResolvedValueOnce({ id: owner, language: "en" });
    await expectRefused(generateSynopsisFromContent("題", "本文", owner));
  });

  it("作品の読み取り失敗では送らない", async () => {
    getProject.mockRejectedValueOnce(new Error());
    await expectRefused(generate());
  });

  it("作品行なしでは送らない", async () => {
    getProject.mockResolvedValueOnce(undefined);
    await expectRefused(generate());
  });

  it.each(["en", null])(
    "作品行の言語 %s を使い、送信中に切り替えても A の監査・使用量になる",
    async (language) => {
      getProject.mockResolvedValueOnce({ id: "A", language });
      invoke.mockImplementationOnce(async () => {
        publishCurrentProjectId("B");
        tree.projectId = "B";
        return response;
      });
      await expect(generate()).resolves.toBe("概要");
      expect(getProject.mock.calls).toEqual([["A"]]);
      const messages = [
        {
          role: "user",
          content: getPromptCatalog(
            language ?? "ja",
          ).chatApi.buildSynopsisFromContentPrompt("題", "本文"),
        },
      ];
      expect(beginAudit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          projectId: "A",
          pathId: "synopsis",
          request: expect.objectContaining({ messages }),
        }),
      );
      expect(invoke).toHaveBeenCalledExactlyOnceWith(
        "send_chat_message",
        expect.objectContaining({
          messages,
          auditContext: expect.objectContaining({
            projectId: "A",
            pathId: "synopsis",
          }),
        }),
      );
      expect(recordUsage).toHaveBeenCalledExactlyOnceWith({
        projectId: "A",
        surface: "synopsis",
        tokensIn: 9,
        tokensOut: 2,
      });
    },
  );
});

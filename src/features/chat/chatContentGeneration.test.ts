import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { cancelAiAuditExecution } from "@/features/ai-audit/api";
import { useSynopsisSuggestionStore } from "@/features/editor/synopsisSuggestionStore";
import { loadSceneContent } from "@/features/tree/api";
import { getPromptCatalog } from "@/prompts";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { generateSynopsisFromContent } from "./chatContentGeneration";
import * as lazyTransport from "./lazyTransportApi";
import * as transport from "./singleShotTransport";

const { tree, getProject, beginAudit, invoke, recordUsage } = vi.hoisted(
  () => ({
    tree: {
      projectId: "A",
      nodes: [{ id: "scene", title: "題", projectId: "A" }],
    },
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
vi.mock("@/features/tree/api", () => ({ loadSceneContent: vi.fn() }));
vi.mock("sonner", () => ({ toast: { dismiss: vi.fn(), error: vi.fn() } }));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));
vi.mock("./chatApi", async () => import("./chatContentGeneration"));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: recordUsage,
}));
vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: beginAudit,
  markAiAuditDispatched: vi.fn(),
  cancelAiAuditExecution: vi.fn(),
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

const workspace = { path: "/workspace/a", openRevision: 1 };
const otherWorkspace = { path: "/workspace/b", openRevision: 2 };
const generate = () =>
  generateSynopsisFromContent("題", "本文", { projectId: "A", workspace });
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
    setCurrentWorkspaceIdentity(workspace);
    publishCurrentProjectId("A");
    tree.projectId = "A";
    getProject.mockResolvedValue({ id: "A", language: "en" });
    invoke.mockResolvedValue(response);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    publishCurrentProjectId(null);
    setCurrentWorkspaceIdentity(null);
  });

  it("場面の本文を待つ間に別の作業場所の同じ作品 ID に替わったら送らない", async () => {
    const reading = gate();
    vi.mocked(loadSceneContent).mockImplementationOnce(async () => {
      await reading.wait;
      return "本文";
    });
    useSynopsisSuggestionStore.setState({ pendingSceneId: "scene" });
    const result = useSynopsisSuggestionStore.getState().generate();
    expect(loadSceneContent).toHaveBeenCalledWith("scene");
    setCurrentWorkspaceIdentity(otherWorkspace);
    reading.release();
    await result;
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(beginAudit).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it.each(["別作品", "別の作業場所の同じ作品 ID"])(
    "送信モジュールの読み込み中に %s に替わったら送らない",
    async (next) => {
      const loading = gate();
      vi.spyOn(lazyTransport, "loadSingleShotTransport").mockImplementationOnce(
        async () => {
          await loading.wait;
          return transport;
        },
      );
      const result = generate();
      if (next === "別作品") {
        publishCurrentProjectId("B");
        tree.projectId = "B";
      } else {
        setCurrentWorkspaceIdentity(otherWorkspace);
      }
      loading.release();
      await expectRefused(result);
      expect(getProject).not.toHaveBeenCalledWith("B");
    },
  );

  it.each(["B", null, "別の作業場所の同じ作品 ID"])(
    "作品行を待つ間に A→%s なら送信も監査もしない",
    async (next) => {
      const reading = gate();
      getProject.mockImplementationOnce(async () => {
        await reading.wait;
        return { id: "A", language: "en" };
      });
      const result = generate();
      await vi.waitFor(() => expect(getProject).toHaveBeenCalledWith("A"));
      if (next === "別の作業場所の同じ作品 ID") {
        setCurrentWorkspaceIdentity(otherWorkspace);
      } else {
        publishCurrentProjectId(next);
      }
      reading.release();
      await expectRefused(result);
    },
  );

  it.each([
    null,
    { ...workspace, openRevision: 2 },
    { ...workspace, path: otherWorkspace.path },
  ])(
    "現在の作業場所が null・版違い・パス違いなら送らない (%j)",
    async (next) => {
      setCurrentWorkspaceIdentity(next);
      await expectRefused(generate());
    },
  );

  it("監査用の正規化で別 ID になる本文は送らない", async () => {
    const owner = " A ";
    publishCurrentProjectId(owner);
    tree.projectId = owner;
    getProject.mockResolvedValueOnce({ id: owner, language: "en" });
    await expectRefused(
      generateSynopsisFromContent("題", "本文", {
        projectId: owner,
        workspace,
      }),
    );
  });

  it("呼び手に作業場所が無かった場合は現在の場所で代用しない", async () => {
    await expectRefused(
      generateSynopsisFromContent("題", "本文", {
        projectId: "A",
        workspace: null,
      }),
    );
  });

  it("監査開始後でも IPC の実行時に同じ場所を開き直していれば送信を取り消す", async () => {
    const send = vi.fn(() => response);
    invoke.mockImplementationOnce(async (_command, _args, guard) => {
      setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
      return guard.allow() ? send() : guard.cancelledValue;
    });
    await expect(generate()).rejects.toThrow();
    expect(beginAudit).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(cancelAiAuditExecution).toHaveBeenCalledTimes(1);
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it("送信後に別の作業場所へ切り替わってもその使用量台帳に書かない", async () => {
    invoke.mockImplementationOnce(async () => {
      setCurrentWorkspaceIdentity(otherWorkspace);
      return response;
    });
    await expect(generate()).resolves.toBe("概要");
    expect(recordUsage).not.toHaveBeenCalled();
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
          expectedWorkspacePath: workspace.path,
          request: expect.objectContaining({ messages }),
        }),
      );
      expect(invoke).toHaveBeenCalledExactlyOnceWith(
        "send_chat_message",
        expect.objectContaining({
          messages,
          auditContext: expect.objectContaining({
            expectedWorkspacePath: workspace.path,
            projectId: "A",
            pathId: "synopsis",
          }),
        }),
        expect.objectContaining({ allow: expect.any(Function) }),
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

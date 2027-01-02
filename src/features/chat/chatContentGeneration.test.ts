import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast, type ExternalToast } from "sonner";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { cancelAiAuditExecution } from "@/features/ai-audit/api";
import { useSynopsisSuggestionStore } from "@/features/editor/synopsisSuggestionStore";
import { loadSceneContent } from "@/features/tree/api";
import { getPromptCatalog } from "@/prompts";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  generateSessionTitle,
  generateSynopsisFromContent,
} from "./chatContentGeneration";
import * as lazyTransport from "./lazyTransportApi";
import * as transport from "./singleShotTransport";
import { resolveChatTurnRoute } from "./turn/resolveTurnRoute";
import { DEFAULT_AI_SETTINGS } from "./types";

const { tree, getProject, beginAudit, invoke, recordUsage } = vi.hoisted(
  () => ({
    tree: {
      projectId: "A",
      nodes: [{ id: "scene", title: "題", projectId: "A" }],
      updateSynopsis: vi.fn(),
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
vi.mock("@/features/tree/api", () => ({
  loadSceneContent: vi.fn(),
  getNode: vi.fn(async () => ({ nodeType: "scene" })),
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    dismiss: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  }),
}));
const titleState = vi.hoisted(() => ({
  blockedProject: "",
  bodyWrite: true,
  restricted: false,
  refresh: vi.fn(),
}));
// 英語の指示文の「未読込」と「読込の失敗」だけを、この試験の中で作る（実体は読込み済みのまま）。
const englishPrompts = vi.hoisted(() => ({ unloaded: false }));
vi.mock("@/prompts/index", async (original) => {
  const actual = await original<typeof import("@/prompts/index")>();
  return {
    ...actual,
    englishPromptsPending: (lang: string) =>
      englishPrompts.unloaded
        ? lang === "en"
        : actual.englishPromptsPending(lang),
    ensurePromptsForLanguage: async (
      lang: Parameters<typeof actual.ensurePromptsForLanguage>[0],
    ) => {
      if (englishPrompts.unloaded && lang === "en") {
        throw new Error("英語の指示文の読込に失敗");
      }
      return actual.ensurePromptsForLanguage(lang);
    },
  };
});
vi.mock("@/features/ai-policy/refreshMissingProject", () => ({
  refreshProjectListOnceIfCurrentMissing: titleState.refresh,
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "A",
  useProjectStore: {
    getState: () => ({
      projects: ["A", "B"].map((id) => ({
        id,
        aiPolicy: JSON.stringify({
          preset: "custom",
          toggles: {
            chat: id !== titleState.blockedProject,
            bodyWrite: titleState.bodyWrite,
            analysis: true,
          },
        }),
      })),
    }),
  },
}));
vi.mock("@/features/license/store", () => ({
  useLicenseStore: {
    getState: () => ({
      licensingEnabled: titleState.restricted,
      status: "revoked",
    }),
  },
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
  useAiSettingsStore: {
    getState: () => ({ settings: titleRoute.effectiveSettings }),
  },
}));
const titleRoute = resolveChatTurnRoute({
  surface: "chat",
  activeSettings: { ...DEFAULT_AI_SETTINGS, model: "model" },
  taskEffort: "low",
});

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

describe("generateSessionTitle の送信権限", () => {
  it("英語の作品で英語の指示文の読込に失敗したら、送信せず null を返す", async () => {
    englishPrompts.unloaded = true;
    try {
      await expect(
        generateSessionTitle("質問", "返答", titleRoute, "en", "A"),
      ).resolves.toBeNull();
    } finally {
      englishPrompts.unloaded = false;
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  const title = (projectId = "A") =>
    generateSessionTitle("質問", "返答", titleRoute, "ja", projectId);

  beforeEach(() => {
    vi.clearAllMocks();
    invoke.mockResolvedValue(response);
  });
  afterEach(() => {
    titleState.blockedProject = "";
    titleState.restricted = false;
  });

  it("開始時の経路の照合が失敗しても監査・送信せず null を返す", async () => {
    const isTitleRoleCurrent = vi.fn(() => {
      throw new RangeError("invalid route");
    });
    await expect(
      generateSessionTitle("質問", "返答", {
        ...titleRoute,
        isTitleRoleCurrent,
      }),
    ).resolves.toBeNull();
    expect(isTitleRoleCurrent).toHaveBeenCalledOnce();
    expect(beginAudit).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(["policy", "license"])(
    "開始時に %s が禁止なら監査も送信もしない",
    async (cause) => {
      if (cause === "policy") titleState.blockedProject = "A";
      else titleState.restricted = true;
      const result = await title();
      expect(invoke).not.toHaveBeenCalled();
      expect(beginAudit).not.toHaveBeenCalled();
      expect(cancelAiAuditExecution).not.toHaveBeenCalled();
      expect(result).toBeNull();
    },
  );

  it("開始時に禁止なら、日本語の目録を待つ間に許可されても送らない", async () => {
    titleState.blockedProject = "A";
    const result = title();
    titleState.blockedProject = "";
    await expect(result).resolves.toBeNull();
    expect(beginAudit).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("未読込の題の作品では一覧を読み直さず chat を許可する", async () => {
    titleState.blockedProject = "A";
    await expect(title("missing")).resolves.toBe("概要");
    expect(invoke).toHaveBeenCalledOnce();
    expect(titleState.refresh).not.toHaveBeenCalled();
  });

  it.each(["A", "B"])(
    "現在は A、禁止は %s のとき題の作品 B で判定する",
    async (blocked) => {
      titleState.blockedProject = blocked;
      const result = await title("B");
      expect(invoke).toHaveBeenCalledTimes(blocked === "B" ? 0 : 1);
      expect(result).toBe(blocked === "B" ? null : "概要");
    },
  );

  it.each(["policy", "license"])(
    "監査後に %s が禁止なら IPC 直前で取り消す",
    async (cause) => {
      const send = vi.fn(() => response);
      invoke.mockImplementationOnce(async (_command, _args, guard) => {
        if (cause === "policy") titleState.blockedProject = "A";
        else titleState.restricted = true;
        return !guard || guard.allow() ? send() : guard.cancelledValue;
      });
      const result = await title();
      expect(beginAudit).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
      expect(cancelAiAuditExecution).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ pathId: "session_title" }),
        expect.objectContaining({ reason: "send-authority-lost" }),
      );
      expect(recordUsage).not.toHaveBeenCalled();
      expect(result).toBeNull();
    },
  );
});

describe("generateSynopsisFromContent の作品境界", () => {
  it("英語の作品で英語の指示文の読込に失敗したら、送信も監査もせずに拒む", async () => {
    englishPrompts.unloaded = true;
    try {
      await expect(
        generateSynopsisFromContent("題", "本文", {
          projectId: "A",
          workspace,
        }),
      ).rejects.toThrow();
    } finally {
      englishPrompts.unloaded = false;
    }
    expect(invoke).not.toHaveBeenCalled();
    expect(beginAudit).not.toHaveBeenCalled();
  });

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

  function propose() {
    useSynopsisSuggestionStore.getState().propose("scene");
    const options = vi.mocked(toast).mock.lastCall?.[1];
    const click = (action: ExternalToast["action"]) => {
      if (!action || typeof action !== "object" || !("onClick" in action)) {
        throw new Error("提案がない");
      }
      return action.onClick({} as never);
    };
    return {
      accept: () => click(options?.action),
      dismiss: () => click(options?.cancel),
    };
  }

  it.each(["別の場所", "開き直し", "別作品"])(
    "通知を出した後に%sになれば、同じ場面IDでも本文読取・監査・送信・保存は0件",
    async (change) => {
      const { accept } = propose();
      if (change === "別作品") publishCurrentProjectId("B");
      else
        setCurrentWorkspaceIdentity(
          change === "別の場所"
            ? otherWorkspace
            : { ...workspace, openRevision: 2 },
        );
      await accept();
      expect(loadSceneContent).not.toHaveBeenCalled();
      expect(beginAudit).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
      expect(recordUsage).not.toHaveBeenCalled();
      expect(tree.updateSynopsis).not.toHaveBeenCalled();
    },
  );

  it("古い通知では同じIDの新しい提案を実行も取り消しもできない", async () => {
    const old = propose();
    setCurrentWorkspaceIdentity(otherWorkspace);
    const current = propose();
    vi.mocked(loadSceneContent).mockResolvedValue("本文");
    old.dismiss();
    await old.accept();
    expect(loadSceneContent).not.toHaveBeenCalled();
    await current.accept();
    await vi.waitFor(() =>
      expect(tree.updateSynopsis).toHaveBeenCalledExactlyOnceWith(
        "scene",
        "概要",
      ),
    );
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("場面の本文を待つ間に別の作業場所の同じ作品 ID に替わったら送らない", async () => {
    const reading = gate();
    vi.mocked(loadSceneContent).mockImplementationOnce(async () => {
      await reading.wait;
      return "本文";
    });
    const result = propose().accept();
    await vi.waitFor(() =>
      expect(loadSceneContent).toHaveBeenCalledExactlyOnceWith("scene"),
    );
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

  it("準備の間に本文の提案がオフになったら、単発の送信を出さない", async () => {
    const send = vi.fn(() => response);
    invoke.mockImplementationOnce(async (_command, _args, guard) => {
      titleState.bodyWrite = false;
      return guard.allow() ? send() : guard.cancelledValue;
    });
    try {
      await expect(generate()).rejects.toThrow();
    } finally {
      titleState.bodyWrite = true;
    }
    expect(cancelAiAuditExecution).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it("送出を許さない時は、単発の送信を出さない", async () => {
    const send = vi.fn(() => response);
    invoke.mockImplementationOnce(async (_command, _args, guard) =>
      guard.allow() ? send() : guard.cancelledValue,
    );
    await expect(
      generateSynopsisFromContent(
        "題",
        "本文",
        { projectId: "A", workspace },
        () => false,
      ),
    ).rejects.toThrow();
    expect(beginAudit).toHaveBeenCalledOnce();
    expect(cancelAiAuditExecution).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(recordUsage).not.toHaveBeenCalled();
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

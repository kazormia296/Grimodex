// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { toast, Toaster } from "sonner";
import { sceneHtml } from "@/lib/__fixtures__/sceneBodies";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

const {
  mockBlockIfPolicyOff,
  mockIsBlocked,
  mockUpdateSynopsis,
  mockGenerate,
  mockLoadScene,
} = vi.hoisted(() => ({
  mockBlockIfPolicyOff: vi.fn(() => false),
  mockIsBlocked: vi.fn(() => false),
  mockUpdateSynopsis: vi.fn().mockResolvedValue(undefined),
  mockGenerate: vi.fn().mockResolvedValue("生成あらすじ"),
  mockLoadScene: vi.fn(),
}));

vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: mockBlockIfPolicyOff,
  isAiFeatureBlockedByPolicy: mockIsBlocked,
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: () => ({
      nodes: [{ id: "s1", projectId: "owner", title: "T", nodeType: "scene" }],
      updateSynopsis: mockUpdateSynopsis,
    }),
  },
}));
const getNode = vi.hoisted(() => vi.fn());
vi.mock("@/features/tree/api", () => ({
  loadSceneContent: mockLoadScene,
  getNode,
}));
vi.mock("@/features/chat/chatApi", () => ({
  generateSynopsisFromContent: mockGenerate,
}));
vi.mock("i18next", () => ({ default: { t: (k: string) => k } }));

import { useSynopsisSuggestionStore } from "./synopsisSuggestionStore";

beforeEach(() => {
  vi.clearAllMocks();
  mockLoadScene.mockReset().mockResolvedValue("本文テキスト");
  mockBlockIfPolicyOff.mockReturnValue(false);
  mockIsBlocked.mockReturnValue(false);
  useSynopsisSuggestionStore.setState({ pending: null });
  publishCurrentProjectId("owner");
  setCurrentWorkspaceIdentity({ path: "/a", openRevision: 1 });
});

afterEach(() => {
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

function acceptProposal() {
  useSynopsisSuggestionStore.getState().propose("s1");
  const { generate, pending } = useSynopsisSuggestionStore.getState();
  if (!pending) throw new Error("提案がない");
  return generate(pending);
}

describe("生成提案の通知", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["Dismiss", "Generate", "自動終了", "表示中に置き換え"])(
    "%s: 旧通知の退場後も、同じ場面 ID の新しいボタンで一度だけ生成できる",
    async (exit) => {
      vi.useFakeTimers();
      render(<Toaster />);
      const advance = (ms: number) => {
        act(() => {
          vi.advanceTimersByTime(ms);
        });
      };
      const { propose } = useSynopsisSuggestionStore.getState();
      toast("別の通知", { duration: Infinity });
      propose("s1");
      advance(0);
      const workspace = { path: "/b", openRevision: 2 };
      setCurrentWorkspaceIdentity(workspace);
      if (exit === "Dismiss" || exit === "Generate") {
        fireEvent.click(screen.getByRole("button", { name: exit }));
      } else if (exit === "自動終了") {
        advance(10000);
      }
      propose("s1");
      advance(48); // Sonner の表示予約と dismiss の animation frame を通す。
      advance(200); // 旧通知の退場タイマーが DOM から削除する。
      expect(mockLoadScene).not.toHaveBeenCalled();
      expect(screen.getByText("別の通知")).toBeInTheDocument();
      const generate = screen.getByRole("button", { name: "Generate" });
      await act(async () => {
        fireEvent.click(generate);
        fireEvent.click(generate);
        await vi.dynamicImportSettled();
      });
      expect(mockGenerate).toHaveBeenCalledExactlyOnceWith(
        "T",
        "本文テキスト",
        { projectId: "owner", workspace },
        expect.any(Function),
      );
      expect(mockUpdateSynopsis).toHaveBeenCalledExactlyOnceWith(
        "s1",
        "生成あらすじ",
      );
    },
  );
});

describe("synopsisSuggestionStore — bodyWrite gate", () => {
  it("propose: bodyWrite=off なら提案を出さない", () => {
    mockIsBlocked.mockReturnValue(true);
    useSynopsisSuggestionStore.getState().propose("s1");
    expect(useSynopsisSuggestionStore.getState().pending).toBeNull();
  });

  it("propose: 許可時は場面の提案を保持する", () => {
    mockIsBlocked.mockReturnValue(false);
    useSynopsisSuggestionStore.getState().propose("s1");
    expect(useSynopsisSuggestionStore.getState().pending?.sceneId).toBe("s1");
  });

  it.each(["", "本文"])(
    "除外ノートの提案は生成せず終了する: %s",
    async (raw) => {
      mockLoadScene.mockResolvedValueOnce(raw);
      const info = vi.spyOn(toast, "info");
      getNode.mockResolvedValueOnce({
        nodeType: "note",
        contextMode: "hidden",
      });
      await acceptProposal();
      expect(mockGenerate).not.toHaveBeenCalled();
      expect(mockUpdateSynopsis).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith("inlineAi.noteHidden", {
        id: "inlineAi.noteHidden",
      });
      info.mockRestore();
    },
  );

  it("HTML から言及を除いた本文であらすじを生成する", async () => {
    mockLoadScene.mockResolvedValueOnce(sceneHtml);
    await acceptProposal();
    expect(mockGenerate.mock.calls[0][1]).toBe("前後\n");
  });

  it.each([
    ["送信が止まった", () => Promise.reject(new Error("blocked"))],
    ["生成が終わった", () => Promise.resolve("生成あらすじ")],
  ])(
    "generate: 待つ間に bodyWrite がオフになり%s時は、書かずに拒否だけを出す",
    async (_, result) => {
      const error = vi.spyOn(toast, "error");
      const success = vi.spyOn(toast, "success");
      mockGenerate.mockImplementationOnce(() => {
        mockBlockIfPolicyOff.mockReturnValue(true);
        return result();
      });
      await acceptProposal();
      expect(mockGenerate).toHaveBeenCalledOnce();
      expect(mockBlockIfPolicyOff).toHaveBeenCalledTimes(2);
      expect(mockUpdateSynopsis).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(success).not.toHaveBeenCalled();
      error.mockRestore();
      success.mockRestore();
    },
  );

  describe("平文化の module を待つ間", () => {
    const original = () =>
      vi.importActual<typeof import("@/lib/prosemirror")>("@/lib/prosemirror");
    afterEach(() => {
      vi.doUnmock("@/lib/prosemirror");
    });

    it("何も送らず、読み込んだ後の本文で生成する", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const requested = vi.fn();
      vi.doMock("@/lib/prosemirror", async () => {
        requested();
        await gate;
        return original();
      });
      mockLoadScene.mockResolvedValue("<p>待つ前の本文</p>");
      const generating = acceptProposal();
      await vi.waitFor(() => expect(requested).toHaveBeenCalledOnce());
      expect(mockGenerate).not.toHaveBeenCalled();
      mockLoadScene.mockResolvedValue(sceneHtml);
      release();
      await generating;
      expect(mockGenerate).toHaveBeenCalledOnce();
      expect(mockGenerate.mock.calls[0][1]).toBe("前後\n");
    });

    it("読み込みに失敗したら何も送らず、あらすじも変えない", async () => {
      vi.doMock("@/lib/prosemirror", () => {
        throw new Error("module");
      });
      mockLoadScene.mockResolvedValue(sceneHtml);
      const error = vi.spyOn(toast, "error");
      await acceptProposal();
      expect(mockGenerate).not.toHaveBeenCalled();
      expect(mockUpdateSynopsis).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        "editor.status.synopsisGenerateFailed",
      );
      error.mockRestore();
    });
  });

  it("generate: bodyWrite=off なら生成を呼ばず即 return", async () => {
    mockBlockIfPolicyOff.mockReturnValue(true);
    await acceptProposal();
    expect(mockBlockIfPolicyOff).toHaveBeenCalledWith("bodyWrite");
    expect(mockGenerate).not.toHaveBeenCalled();
    expect(mockUpdateSynopsis).not.toHaveBeenCalled();
  });

  it("generate: 本文の読取り前の持ち主を渡し、成功時に updateSynopsis を呼ぶ", async () => {
    const workspace = { path: "/a", openRevision: 1 };
    setCurrentWorkspaceIdentity(workspace);
    mockLoadScene.mockImplementationOnce(async () => {
      setCurrentWorkspaceIdentity({ path: "/b", openRevision: 2 });
      return "本文テキスト";
    });
    await acceptProposal();
    expect(mockGenerate).toHaveBeenCalledWith(
      "T",
      "本文テキスト",
      { projectId: "owner", workspace },
      expect.any(Function),
    );
    expect(mockUpdateSynopsis).toHaveBeenCalledWith("s1", "生成あらすじ");
  });
});

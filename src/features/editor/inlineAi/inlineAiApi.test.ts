import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { useTreeStore } from "@/features/tree/treeStore";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";

vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
import {
  buildSystemPrompt,
  buildUserPrompt,
  generateInlineAi,
} from "./inlineAiApi";
import { InlineAiPhaseBodyBlockedError } from "./inlineAiPhaseBody";
import { sendInlineAiStream } from "./inlineAiStreamLoader";
import type { InlineAiCommand, InlineAiContext } from "./inlineAiTypes";

vi.mock("./inlineAiStreamLoader", () => ({
  sendInlineAiStream: vi.fn(),
}));

const cmd: InlineAiCommand = {
  id: "continue",
  label: "Continue",
  description: "",
  mode: "insert",
  needsSelection: false,
};

function ctx(overrides: Partial<InlineAiContext> = {}): InlineAiContext {
  return {
    projectTitle: "Proj",
    sceneTitle: "Scene",
    sceneText: "本文",
    codexSummaries: "",
    ...overrides,
  };
}

describe("buildSystemPrompt", () => {
  it("mentions project and scene titles", () => {
    const text = buildSystemPrompt(cmd, ctx());
    expect(text).toContain("Proj");
    expect(text).toContain("Scene");
  });

  it("includes codexSummaries section when non-empty", () => {
    const text = buildSystemPrompt(
      cmd,
      ctx({ codexSummaries: "- Alice: 騎士" }),
    );
    expect(text).toContain("## 関連設定");
    expect(text).toContain("- Alice: 騎士");
  });

  it("omits codexSummaries section when empty", () => {
    const text = buildSystemPrompt(cmd, ctx({ codexSummaries: "" }));
    expect(text).not.toContain("## 関連設定");
  });
});

describe("buildUserPrompt", () => {
  it("injects sceneText for all commands", () => {
    const text = buildUserPrompt(cmd, ctx({ sceneText: "シーン本文テキスト" }));
    expect(text).toContain("## シーン本文");
    expect(text).toContain("シーン本文テキスト");
  });

  it("adds cursorContext block for /continue (insert-mode)", () => {
    const text = buildUserPrompt(
      cmd,
      ctx({ cursorContext: "前【カーソル】後" }),
    );
    expect(text).toContain("## カーソル周辺");
    expect(text).toContain("【カーソル】");
  });

  it("adds selection block for /rewrite (replace-mode)", () => {
    const rewrite: InlineAiCommand = {
      ...cmd,
      id: "rewrite",
      mode: "replace",
      needsSelection: true,
    };
    const text = buildUserPrompt(rewrite, ctx({ selectedText: "原文" }));
    expect(text).toContain("## 選択テキスト");
    expect(text).toContain("原文");
  });

  it("interpolates arg for /tone", () => {
    const tone: InlineAiCommand = {
      ...cmd,
      id: "tone",
      mode: "replace",
      needsSelection: true,
      needsArg: true,
    };
    const text = buildUserPrompt(tone, ctx({ selectedText: "x", arg: "硬質" }));
    expect(text).toContain("「硬質」");
  });

  it("interpolates arg for /translate", () => {
    const tr: InlineAiCommand = {
      ...cmd,
      id: "translate",
      mode: "replace",
      needsSelection: true,
      needsArg: true,
    };
    const text = buildUserPrompt(tr, ctx({ selectedText: "x", arg: "英語" }));
    expect(text).toContain("「英語」");
  });
});

describe("インライン AI のストリーム", () => {
  beforeEach(() => {
    vi.mocked(recordAiUsage).mockClear();
    useTreeStore.setState({ projectId: "project" });
  });

  afterEach(() => {
    useTreeStore.setState({
      projectId: useTreeStore.getInitialState().projectId,
    });
    vi.mocked(sendInlineAiStream).mockReset();
  });

  it("応答待ちに作品が切り替わっても使用量は開始時の作品に付く", async () => {
    vi.mocked(sendInlineAiStream).mockImplementationOnce(
      async (_, _audit, callbacks) => {
        callbacks.onDispatch?.();
        useTreeStore.setState({ projectId: "other" });
        callbacks.onDone({
          stopReason: "end_turn",
          inputTokens: 1,
          outputTokens: 2,
        });
        return vi.fn<() => void>();
      },
    );
    await generateInlineAi(cmd, ctx(), vi.fn());
    expect(recordAiUsage).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "project" }),
    );
  });

  it("開始前の中止は作品がなくても送信も記録もしない", async () => {
    useTreeStore.setState({ projectId: "" });
    const result = await generateInlineAi(
      cmd,
      ctx(),
      vi.fn(),
      AbortSignal.abort(),
    );
    expect(result.stopReason).toBe("stopped");
    expect(sendInlineAiStream).not.toHaveBeenCalled();
    expect(recordAiUsage).not.toHaveBeenCalled();
  });

  it("IPC キューが Phase 本文を拒否したら専用の例外をそのまま返す", async () => {
    const cause = new InlineAiPhaseBodyBlockedError();
    vi.mocked(sendInlineAiStream).mockImplementationOnce(
      async (_messages, _audit, callbacks) => {
        callbacks.onError(cause.message, cause);
        return vi.fn<() => void>();
      },
    );

    await expect(
      generateInlineAi(cmd, ctx(), vi.fn(), undefined, "ja", {
        kind: "codex",
        id: "entry",
        phaseId: "P",
      }),
    ).rejects.toBe(cause);
  });

  it("通常のストリームエラーはメッセージを持つ Error で返す", async () => {
    vi.mocked(sendInlineAiStream).mockImplementationOnce(
      async (_messages, _audit, callbacks) => {
        callbacks.onError("通信エラー");
        return vi.fn<() => void>();
      },
    );

    const result = generateInlineAi(cmd, ctx(), vi.fn());
    await expect(result).rejects.toThrow("通信エラー");
    await expect(result).rejects.not.toBeInstanceOf(
      InlineAiPhaseBodyBlockedError,
    );
  });
});

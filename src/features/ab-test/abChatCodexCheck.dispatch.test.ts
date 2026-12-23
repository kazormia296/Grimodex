// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as audit from "@/features/ai-audit/api";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { useWorkspaceStore } from "@/features/workspace/store";
import i18next from "@/lib/i18n";
import { invoke } from "@/lib/tauri";
import { createChatAbDispatcher, type AbRecheckResult } from "./abDispatchers";
import { runAbComparison } from "./abHarness";

vi.mock("@/lib/tauri", { spy: true });
vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: vi.fn(async (input) => ({
    ...input,
    expectedWorkspacePath: "/test.gdx",
    executionId: crypto.randomUUID(),
    parentExecutionId: null,
    startedAt: 1,
  })),
  beginAiAuditExecutionInWorkspace: vi.fn(),
  cacheHitAiAuditExecution: vi.fn(),
  markAiAuditDispatched: vi.fn(),
  completeAiAuditExecution: vi.fn(),
  cancelAiAuditExecution: vi.fn(),
  failAiAuditExecution: vi.fn(),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));

const prompt = "SAMPLE-7F3A 灯台の鍵を持つ";
const sent: string[] = [];
let canSend: boolean;
let stored: string;
let busy: Promise<void>;
let resume: () => void;
let rest: Promise<void>;
let resumeRest: () => void;
// 再照合の理由：設定が変わった（visibility）／文だけが変わった（changed）。
const recheck = vi.fn(
  async (): Promise<AbRecheckResult> =>
    !canSend ? "visibility" : stored === prompt ? "ok" : "changed",
);
// 文だけが変わった・組み立てが変わった時の文（照合ではない理由）。
const failure = () => ({
  ok: false,
  error: i18next.t("abTest.buildPromptFailed"),
});
// AI に見せてよいかの照合で止めた時の文。
const visibilityFailure = () => ({
  ok: false,
  error: i18next.t("aiVisibility.unconfirmed"),
});

function run(count: number) {
  const dispatch = createChatAbDispatcher("project", {
    current: { canSend: () => canSend, recheck },
  });
  return runAbComparison(
    { messages: [{ role: "user", content: prompt }] },
    Array.from({ length: count }, (_, i) => ({ model: `model-${i}` })),
    dispatch,
    {
      audit: {
        projectId: "project",
        expectedWorkspacePath: "/test.gdx",
        pathId: "ab_chat",
        settingsAuthority: null,
      },
    },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  sent.length = 0;
  canSend = true;
  stored = prompt;
  busy = new Promise<void>((resolve) => {
    resume = resolve;
  });
  rest = new Promise<void>((resolve) => {
    resumeRest = resolve;
  });
  useWorkspaceStore.setState({
    activeWorkspacePath: "/test.gdx",
    workspaceSwitchInProgress: false,
  });
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openrouter",
      model: "gpt-5.6",
    },
  });
  vi.stubGlobal("grimodex", {
    shell: "electron",
    async invoke(cmd: string, args: { model: string }) {
      if (cmd === "send_chat_message") {
        sent.push(args.model);
        if (args.model !== "model-0") await rest;
      }
      await busy;
      return {
        ok: true,
        value: {
          blocks: [{ type: "text", content: "応答" }],
          stopReason: "end_turn",
          inputTokens: 1,
          outputTokens: 1,
        },
      };
    },
  });
});

afterEach(() => vi.unstubAllGlobals());

it.each(["監査", "IPC"])(
  "チャットの比較の枠は送る時点の公開の設定で扱う（%s）",
  async (stage) => {
    const pending =
      stage === "IPC"
        ? Array.from({ length: 4 }, () => invoke("busy_mutation"))
        : [];
    if (stage === "監査")
      vi.mocked(audit.markAiAuditDispatched).mockReturnValueOnce(busy);
    const result = run(1);
    try {
      await vi.waitFor(
        () => {
          if (stage === "監査")
            expect(audit.markAiAuditDispatched).toHaveBeenCalledOnce();
          else
            expect(vi.mocked(invoke).mock.calls.map(([cmd]) => cmd)).toContain(
              "send_chat_message",
            );
        },
        { timeout: 5000 },
      );
      canSend = false;
    } finally {
      resume();
      await Promise.all(pending);
    }
    const [slot] = await result;
    expect(sent).toEqual([]);
    expect(slot.result).toEqual(visibilityFailure());
    expect(audit.beginAiAuditExecution).toHaveBeenCalledOnce();
    expect(audit.cancelAiAuditExecution).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ reason: "send-authority-lost" }),
    );
    expect(audit.completeAiAuditExecution).not.toHaveBeenCalled();
    expect(recordAiUsage).not.toHaveBeenCalled();
  },
);

it.each(["同じ設定", "DB の変更", "公開の設定", "4 枠"])(
  "先の枠の応答後の照合（%s）",
  async (mode) => {
    const result = run(mode === "4 枠" ? 4 : 5);
    try {
      await vi.waitFor(() => expect(sent).toHaveLength(4), { timeout: 5000 });
      expect(recheck).not.toHaveBeenCalled();
      if (mode === "DB の変更") stored = "";
      if (mode === "公開の設定") canSend = false;
      resume();
      if (mode !== "4 枠") {
        await vi.waitFor(() =>
          expect(recheck.mock.calls.length + sent.length).toBeGreaterThan(4),
        );
      }
    } finally {
      resume();
      resumeRest();
    }
    const slots = await result;
    const count = mode === "同じ設定" ? 5 : 4;
    expect(sent.sort()).toEqual(
      Array.from({ length: count }, (_, i) => `model-${i}`),
    );
    expect(audit.beginAiAuditExecution).toHaveBeenCalledTimes(count);
    expect(audit.completeAiAuditExecution).toHaveBeenCalledTimes(count);
    expect(audit.cancelAiAuditExecution).not.toHaveBeenCalled();
    expect(recordAiUsage).toHaveBeenCalledTimes(count);
    expect(recheck).toHaveBeenCalledTimes(mode === "4 枠" ? 0 : 1);
    if (mode === "DB の変更") expect(slots[4].result).toEqual(failure());
    if (mode === "公開の設定")
      expect(slots[4].result).toEqual(visibilityFailure());
  },
);

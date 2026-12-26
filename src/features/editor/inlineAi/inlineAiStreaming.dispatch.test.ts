// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@/lib/tauri";
import { seedWritableProject } from "@/test-utils/writableProject";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { useCodexStore } from "@/features/codex/codexStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { generateInlineAi } from "./inlineAiApi";
import { setInlineAiCodexSources } from "./inlineAiBodySources";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import {
  bindInlineAiPrompt,
  InlineAiPhaseBodyBlockedError,
} from "./inlineAiPhaseBody";
import { sendInlineAiStream } from "./inlineAiStreaming";

vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: vi.fn(async (input: Record<string, unknown>) => ({
    ...input,
    expectedWorkspacePath: "/test.gdx",
    operationId: "operation",
    executionId: "execution",
    parentExecutionId: null,
    startedAt: 1,
  })),
  markAiAuditDispatched: vi.fn(async () => {}),
  completeAiAuditExecution: vi.fn(async () => {}),
  cancelAiAuditExecution: vi.fn(async () => {}),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/lib/tauri", { spy: true });
vi.mock("@/features/codex/api", () => ({
  getCodexEntry: async () => ({ contextMode: "always" }),
}));

const BASE = { kind: "codex", id: "entry", phaseId: null } as const;
const RESPONSE = { ok: true, value: undefined };
const STREAM_COMMAND = "send_inline_ai_stream";

function setBaseMode(contextMode: "always" | "hidden") {
  useCodexStore.setState({
    completionTargets: [
      {
        id: BASE.id,
        name: "項目",
        type: "character",
        aliases: null,
        excludedAliases: null,
        contextMode,
      },
    ],
  });
}

describe.each([
  {
    path: "インライン AI API の文書キー連携",
    abortable: true,
    start: (signal?: AbortSignal) =>
      generateInlineAi(
        {
          id: "continue",
          label: "続ける",
          description: "",
          mode: "insert",
          needsSelection: false,
        },
        setInlineAiCodexSources(
          {
            projectTitle: "作品",
            sceneTitle: "項目",
            sceneText: "本文",
            codexSummaries: "",
          },
          { summaries: new Map() },
        ),
        vi.fn(),
        signal,
        "ja",
        BASE,
      ),
  },
  {
    path: "ストリーミングの送出判定",
    abortable: false,
    start: () =>
      new Promise<void>((resolve, reject) => {
        const message = { role: "user", content: "本文" };
        setInlineAiCodexSources(message, { summaries: new Map() });
        void sendInlineAiStream(
          bindInlineAiPrompt([message], BASE),
          { projectId: "project", pathId: "ab_inline" },
          {
            onTextDelta: vi.fn(),
            onDone: () => resolve(),
            onError: (_, cause) => reject(cause),
          },
        ).catch(reject);
      }),
  },
])("$path", ({ start, abortable }) => {
  beforeEach(() => {
    vi.clearAllMocks();
    useTreeStore.setState({ projectId: "project" });
    publishCurrentProjectId("project");
    seedWritableProject();
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openrouter",
        model: "gpt-5.6",
      },
    });
    setBaseMode("always");
  });

  afterEach(() => {
    publishCurrentProjectId(null);
    vi.unstubAllGlobals();
  });

  if (abortable)
    it("IPC の待機中に中止した生成は送信も記録もしない", async () => {
      let release!: () => void;
      const busy = new Promise<void>((resolve) => {
        release = resolve;
      });
      const bridge = vi.fn(async (command: string) => {
        if (command === "busy_mutation") await busy;
        return RESPONSE;
      });
      vi.stubGlobal("grimodex", {
        shell: "electron",
        invoke: bridge,
        listen: () => () => {},
      });
      const queue = Array.from({ length: 4 }, () => invoke("busy_mutation"));
      const controller = new AbortController();
      const result = start(controller.signal);
      try {
        // vi.waitFor の既定の待ちは 1 秒。全件の実行では足りないことがあるので延ばす。
        await vi.waitFor(
          () =>
            expect(vi.mocked(invoke).mock.calls.map(([cmd]) => cmd)).toContain(
              STREAM_COMMAND,
            ),
          { timeout: 5_000 },
        );
        controller.abort();
        await result;
      } finally {
        release();
        await Promise.all(queue);
      }
      expect(bridge.mock.calls.map(([cmd]) => cmd)).not.toContain(
        STREAM_COMMAND,
      );
      expect(recordAiUsage).not.toHaveBeenCalled();
      // 手元の既定の期限は 5 秒で、送信の待ちと同じ長さになる。
    }, 15_000);

  it.each([
    { name: "待機中に基本設定が非公開になると本文が送られない", hidden: true },
    { name: "基本設定が公開のままなら待機後に本文が送られる", hidden: false },
  ])(
    "$name",
    async ({ hidden }) => {
      let releaseQueue!: () => void;
      const occupied = new Promise<typeof RESPONSE>((resolve) => {
        releaseQueue = () => resolve(RESPONSE);
      });
      const listeners = new Map<string, (payload: unknown) => void>();
      const bridgeInvoke = vi.fn(async (command: string) => {
        if (command === "busy_mutation") return occupied;
        if (command === STREAM_COMMAND) {
          listeners.get("inline-ai:stream-done")?.({
            streamId: "execution",
            stop_reason: "end_turn",
            input_tokens: null,
            output_tokens: null,
          });
        }
        return RESPONSE;
      });
      vi.stubGlobal("grimodex", {
        shell: "electron",
        invoke: bridgeInvoke,
        listen: (event: string, listener: (payload: unknown) => void) => {
          listeners.set(event, listener);
          return () => listeners.delete(event);
        },
      });
      const busy = Array.from({ length: 4 }, () => invoke("busy_mutation"));
      const result = start().then(
        () => null,
        (error: unknown) => error,
      );
      try {
        await vi.waitFor(
          () =>
            expect(
              vi.mocked(invoke).mock.calls.map(([command]) => command),
            ).toContain(STREAM_COMMAND),
          { timeout: 5_000 },
        );
        expect(bridgeInvoke).not.toHaveBeenCalledWith(
          STREAM_COMMAND,
          expect.anything(),
        );
        if (hidden) setBaseMode("hidden");
      } finally {
        releaseQueue();
        await Promise.all([...busy, result]);
      }
      if (hidden) {
        expect(bridgeInvoke).not.toHaveBeenCalledWith(
          STREAM_COMMAND,
          expect.anything(),
        );
        expect(await result).toBeInstanceOf(InlineAiPhaseBodyBlockedError);
      } else {
        expect(bridgeInvoke).toHaveBeenCalledWith(
          STREAM_COMMAND,
          expect.objectContaining({
            messages: expect.arrayContaining([
              expect.objectContaining({
                content: expect.stringContaining("本文"),
              }),
            ]),
          }),
        );
        expect(await result).toBeNull();
      }
      expect(listeners.size).toBe(0);
    },
    15_000,
  );
});

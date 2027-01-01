// @vitest-environment happy-dom
import { createElement } from "react";
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { Editor } from "@tiptap/core";
import {
  englishMark,
  unreadableMark,
  unreadableSummary,
} from "@/../electron/shared/summaryTestCases";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { createInlineAbDispatcher } from "@/features/ab-test/abDispatchers";
import type { AbDispatcher, AbMessage } from "@/features/ab-test/abHarness";
import { useAbComparison } from "@/features/ab-test/useAbComparison";
import * as audit from "@/features/ai-audit/api";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { createCodexMentionExtension } from "@/features/codex/CodexMentionExtension";
import { useCodexStore } from "@/features/codex/codexStore";
import { buildBeatMessages } from "@/features/editor/beat/beatPromptBuilder";
import { buildBeatContextForGeneration } from "@/features/editor/beat/buildBeatContext";
import { streamInlineAiText as streamBeatText } from "@/features/editor/beat/streamInlineAiText";
import { useCodexHighlightStore } from "@/features/editor/codexHighlightStore";
import { getEditorExtensions } from "@/features/editor/extensions";
import {
  beginEntryExclusion,
  clearEntryUnverified,
  markEntryUnverified,
} from "@/features/codex/entryExclusion";
import { AiVisibilityUnconfirmedError } from "@/features/codex/context/codexExclusionCheck";
import { createPhase } from "@/features/codex/phaseApi";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import {
  beginPhaseExclusion,
  clearPhaseUnverified,
  markPhaseUnverified,
} from "@/features/codex/phaseExclusion";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useTreeStore } from "@/features/tree/treeStore";
import i18next from "@/lib/i18n";
import { invoke } from "@/lib/tauri";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { buildAbMessages } from "./abSubmit";
import { generateInlineAi } from "./inlineAiApi";
import {
  addInlineAiBodySources,
  readInlineAiBodySources,
  setInlineAiCodexSources,
} from "./inlineAiBodySources";
import {
  buildInlineAiContextForSend,
  rebuildInlineAiContextForSend,
} from "./inlineAiContext";
import {
  bindInlineAiPrompt,
  InlineAiPhaseBodyBlockedError,
} from "./inlineAiPhaseBody";
import { useInlineAiStore } from "./inlineAiStore";
import { InlineAIToolbar } from "./InlineAIToolbar";
import { streamInlineAiText } from "./inlineAiTransport";
import type { InlineAiContext } from "./inlineAiTypes";
import { sendWhenFresh } from "./sendWhenFresh";
import { useInlineAiDiff } from "./useInlineAiDiff";

vi.mock("@/lib/tauri", { spy: true });
vi.mock("@/features/project/api", () => ({
  getProject: async () => ({ language: "ja" }),
}));
vi.mock("@/features/tree/api", () => ({
  getNode: async () => ({ nodeType: "scene" }),
}));
vi.mock("@/features/ab-test/api", () => ({
  createAbRun: async () => ({ id: "run" }),
}));
vi.mock("@/db/client", () => ({
  db: { select: () => ({ from: () => ({ where: readRows }) }) },
}));
vi.mock("@/features/codex/phaseApi", () => ({
  createPhase: vi.fn(),
  listPhasesByEntryIds: () => readPhases(),
}));
vi.mock("@/features/ai-audit/api", () => ({
  snapshotAiAuditWorkspacePath: () => "/test.gdx",
  beginAiAuditExecutionInWorkspace: vi.fn(),
  cacheHitAiAuditExecution: vi.fn(),
  beginAiAuditExecution: vi.fn(async (input) => ({
    ...input,
    expectedWorkspacePath: "/test.gdx",
    operationId: "operation",
    executionId: crypto.randomUUID(),
    parentExecutionId: null,
    startedAt: 1,
  })),
  markAiAuditDispatched: vi.fn(),
  recordAiAuditPartials: vi.fn(),
  completeAiAuditExecution: vi.fn(),
  cancelAiAuditExecution: vi.fn(),
  failAiAuditExecution: vi.fn(),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));

const kagari = {
  id: "sample-kagari",
  name: "試見カガリ",
  summary: "SAMPLE-7F3A 灯台の鍵を持つ",
};
const minato = {
  id: "sample-minato",
  name: "試見ミナト",
  summary: "SAMPLE-KEEP-1B2C 港の案内役",
};
const key = { kind: "tree", id: "scene-1", storage: "database" } as const;
const command = {
  id: "continue",
  label: "続ける",
  description: "",
  mode: "insert",
  needsSelection: false,
} as const;
const phase = {
  id: "phase",
  entryId: kagari.id,
  anchorNodeId: key.id,
  label: "岬",
  summaryOverride: null,
  contentOverride: null,
  contextModeOverride: null,
  version: 0,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
};
let editor: Editor;
let rows: (typeof kagari & { contextMode: string })[];
let phases: CodexEntryPhase[];
const readRows = vi.fn(async () => rows);
const readPhases = vi.fn(async () => phases);
const sent: string[] = [];
const listeners = new Map<string, (payload: unknown) => void>();
const listen = vi.fn((event: string, handler: (payload: unknown) => void) => {
  listeners.set(event, handler);
  return () => listeners.delete(event);
});
let busy: Promise<void>;
// 提供元の失敗を流す時のメッセージ（照合の停止ではない失敗の試験に使う）。
let providerError: string | null = null;
const release: (() => void)[] = [];

function updateStore() {
  useCodexStore.setState({
    completionTargets: rows.map((row) => ({
      ...row,
      type: "character",
      aliases: null,
      excludedAliases: null,
    })),
  });
  usePhaseStore.setState({ phasesByEntry: { [kagari.id]: phases } });
}

function buildBeforeChange(mode: string) {
  if (mode === "Phase") {
    // 基本設定が非公開で、この場面の Phase だけが要約を公開している。
    rows[0].contextMode = "hidden";
    phases = [
      {
        ...phase,
        contextModeOverride: "mentioned",
        summaryOverride: kagari.summary,
      },
    ];
    updateStore();
  }
  return build();
}

function exclude(mode: string) {
  if (mode === "Phase") phases = [{ ...phase, contextModeOverride: "hidden" }];
  else rows[0] = { ...kagari, contextMode: "hidden" };
  if (mode !== "DB") updateStore();
}

function build(
  codexEntries = [kagari, minato],
  matchedCodexIds = codexEntries.map(({ id }) => id),
) {
  return buildInlineAiContextForSend({
    editor,
    documentKey: key,
    projectTitle: "作品",
    sceneTitle: "岬",
    matchedCodexIds,
    codexEntries,
    projectId: "project",
    sceneId: key.id,
  });
}

const generate = (context: InlineAiContext) =>
  generateInlineAi(command, context, vi.fn(), undefined, "ja", key);
const messages = (context: InlineAiContext) =>
  bindInlineAiPrompt(buildAbMessages(command, context, "ja"), key);
// この file の停止はすべて AI に見せてよいかの照合で止めた場合。
const failure = () => ({
  ok: false,
  error: i18next.t("aiVisibility.unconfirmed"),
});
const dispatch = createInlineAbDispatcher("project");
const slot = (input: AbMessage[], slotIndex = 0) =>
  dispatch(
    input,
    {},
    {
      projectId: "project",
      expectedWorkspacePath: "/test.gdx",
      operationId: "operation",
      slotIndex,
      configFingerprint: String(slotIndex),
    },
  );

function expectBlocked(started = false) {
  expect(sent.map((text) => text.includes(kagari.summary))).toEqual([]);
  expect(audit.beginAiAuditExecution).toHaveBeenCalledTimes(+started);
  expect(audit.cancelAiAuditExecution).toHaveBeenCalledTimes(+started);
  expect(audit.completeAiAuditExecution).not.toHaveBeenCalled();
  expect(audit.failAiAuditExecution).not.toHaveBeenCalled();
  expect(listen).toHaveBeenCalledTimes(started ? 3 : 0);
  expect(listeners.size).toBe(0);
  expect(recordAiUsage).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  sent.length = 0;
  providerError = null;
  rows = [kagari, minato].map((entry) => ({
    ...entry,
    contextMode: "mentioned",
  }));
  phases = [];
  updateStore();
  usePhaseStore.getState().recomputeSceneOrder([makeNodeData({ id: key.id })]);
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
  editor = new Editor({
    extensions: [StarterKit],
    content: "<p>岬の灯台に霧が出た。</p>",
  });
  vi.stubGlobal("grimodex", {
    shell: "electron",
    listen,
    async invoke(
      cmd: string,
      args: { streamId: string; messages: AbMessage[] },
    ) {
      if (cmd === "busy_mutation") await busy;
      if (cmd === "send_inline_ai_stream") {
        sent.push(args.messages.map(({ content }) => content).join("\n"));
        const { streamId } = args;
        if (providerError) {
          listeners.get("inline-ai:stream-error")?.({
            streamId,
            message: providerError,
          });
          return { ok: true, value: undefined };
        }
        listeners.get("inline-ai:stream-chunk")?.({
          streamId,
          delta: "生成文",
          block_type: "text",
        });
        listeners.get("inline-ai:stream-done")?.({
          streamId,
          stop_reason: "end_turn",
        });
      }
      return { ok: true, value: undefined };
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  editor.destroy();
  useInlineAiStore.getState().reset();
  release.splice(0).forEach((end) => end());
  clearEntryUnverified(kagari.id);
  clearPhaseUnverified(phase.id);
  readRows.mockReset();
  listeners.clear();
  publishCurrentProjectId(null);
  usePhaseStore.setState(usePhaseStore.getInitialState());
  useCodexStore.setState({ completionTargets: [] });
  vi.unstubAllGlobals();
});

async function startWithRebuild(excludeBeforeSend = true) {
  const projection = {
    keyRef: { current: "scene" },
    readyRef: { current: true },
    documentKeyRef: { current: key },
  };
  const { result } = renderHook(() =>
    useInlineAiDiff(editor, null, projection),
  );
  const context = await build(rows);
  const rebuild = {
    projectId: "project",
    build: vi.fn((first: InlineAiContext) =>
      rebuildInlineAiContextForSend(first, rows, key),
    ),
  };
  if (excludeBeforeSend) {
    exclude("基本設定");
    // 除外が確定したら送信は続く。従来の停止・手動再試行は未確認の場合で検証する。
    readRows.mockRejectedValueOnce(new Error("read failed"));
  }
  await act(() =>
    result.current.generate(command, context, undefined, rebuild),
  );
  const retry = async () => {
    vi.useFakeTimers();
    await act(async () => {
      await result.current.retry();
      await vi.advanceTimersByTimeAsync(50);
    });
    vi.useRealTimers();
    await vi.waitUntil(() => {
      const { status } = useInlineAiStore.getState();
      return status === "diffShown" || status === "error";
    });
  };
  return { context, rebuild, retry };
}

it("組み直しを重ねても、最初の検出項目と本文の出所を引き継ぐ", async () => {
  const ids = [kagari.id];
  const first = await build(rows, ids);
  phases = [phase];
  updateStore();
  addInlineAiBodySources(first, [{ entryId: kagari.id, phaseId: phase.id }]);
  ids[0] = minato.id;
  const next = await rebuildInlineAiContextForSend(first, [minato], key);
  expect(next).toEqual({ ...first, codexSummaries: "" });
  const last = await rebuildInlineAiContextForSend(next, rows, key);
  expect(last.codexSummaries).toContain(kagari.summary);
  expect(last).toEqual(first);
  expect(readInlineAiBodySources(last)).toEqual(readInlineAiBodySources(first));
  await expect(
    rebuildInlineAiContextForSend({ ...first }, rows, key),
  ).rejects.toThrow();
});

it("組み直しでは、今は無い項目と AI に見せない項目を外す", async () => {
  const removed = { id: "cape", name: "岬", summary: "岬の展望台" };
  rows.push({ ...removed, contextMode: "mentioned" });
  updateStore();
  const { context, rebuild, retry } = await startWithRebuild();
  expect(context.codexSummaries).toContain(removed.summary);
  expect(context.codexSummaries).toContain(kagari.summary);
  rows.pop();
  rows[1] = { ...rows[1], summary: "港で船を待つ案内役" };
  updateStore();
  await retry();
  expect(rebuild.build).toHaveBeenCalledTimes(1);
  expect(rebuild.build).toHaveBeenCalledWith(context);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(rows[1].summary);
  expect(sent[0]).not.toContain(minato.summary);
  expect(sent[0]).not.toContain(removed.summary);
  expect(sent[0]).not.toContain(kagari.summary);
});

it("照合で止まった生成の再試行は、設定を変えた後の文脈で送る", async () => {
  const { rebuild, retry } = await startWithRebuild();
  await retry();
  expect(rebuild.build).toHaveBeenCalledTimes(1);
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toContain(kagari.summary);
  expect(sent[0]).toContain(minato.summary);
  expect(useInlineAiStore.getState().status).toBe("diffShown");
});

it("組み直した文脈も送信時の照合を通り、止まれば同じ種類で止まり ↺ が再び出る", async () => {
  const { rebuild, retry } = await startWithRebuild();
  const firstSession = useInlineAiStore.getState().sessionId;
  rebuild.build.mockImplementationOnce(async (first) => {
    const context = await rebuildInlineAiContextForSend(first, rows, key);
    rows[1] = { ...minato, contextMode: "hidden" };
    updateStore();
    readRows.mockRejectedValueOnce(new Error("read failed"));
    return context;
  });
  await retry();
  expect(rebuild.build).toHaveBeenCalledTimes(1);
  expectBlocked();
  expect(useInlineAiStore.getState().sessionId).not.toBe(firstSession);
  expect(useInlineAiStore.getState().errorKind).toBe(
    "ai-visibility-unconfirmed",
  );
  render(
    createElement(InlineAIToolbar, {
      editor,
      isOwner: true,
      anchorRef: { current: document.body },
      onAccept: vi.fn(),
      onReject: vi.fn(),
      onRetry: retry,
    }),
  );
  expect(screen.getByRole("button", { name: /↺/ })).toBeTruthy();
});

it("照合で止まっていない再試行の後に照合で止まっても、次の再試行は組み直す", async () => {
  const { rebuild, retry } = await startWithRebuild(false);
  exclude("基本設定");
  readRows.mockRejectedValueOnce(new Error("read failed"));
  await retry();
  const firstRetry = useInlineAiStore.getState();
  const firstBuilds = rebuild.build.mock.calls.length;
  await retry();
  expect(rebuild.build).toHaveBeenCalledTimes(1);
  expect(firstBuilds).toBe(0);
  expect(firstRetry.errorKind).toBe("ai-visibility-unconfirmed");
  expect(sent).toHaveLength(2);
  expect(sent[0]).toContain(kagari.summary);
  expect(sent[1]).not.toContain(kagari.summary);
  expect(sent[1]).toContain(minato.summary);
});

it.each(["基本設定", "Phase", "DB", "編集", "除外の解除", "未確認"])(
  "再試行は送る時点の公開の設定で扱う（%s）",
  async (mode) => {
    const projection = {
      keyRef: { current: "scene" },
      readyRef: { current: true },
      documentKeyRef: { current: key },
    };
    const { result } = renderHook(() =>
      useInlineAiDiff(editor, null, projection),
    );
    const context = await buildBeforeChange(mode);
    await act(() => result.current.generate(command, context));
    expect(useInlineAiStore.getState().status).toBe("diffShown");
    expect(sent).toHaveLength(1);
    expect(sent.pop()).toContain(kagari.summary);
    vi.clearAllMocks();
    if (mode === "編集") {
      rows[0] = {
        ...kagari,
        name: "カガリ",
        summary: "鍵",
        contextMode: "always",
      };
      updateStore();
    } else {
      exclude(mode);
      if (mode === "未確認") markEntryUnverified(kagari.id);
      if (mode === "除外の解除") {
        rows[0].contextMode = "mentioned";
        updateStore();
      }
    }
    vi.useFakeTimers();
    await act(async () => {
      await result.current.retry();
      await vi.advanceTimersByTimeAsync(50);
    });
    vi.useRealTimers();
    await vi.waitFor(
      () =>
        expect(useInlineAiStore.getState().status).toMatch(
          /^(diffShown|error)$/,
        ),
      { timeout: 5000 },
    );
    if (mode === "編集" || mode === "除外の解除") {
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(kagari.summary);
      return;
    }
    if (mode !== "未確認") {
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain(kagari.name);
      expect(sent[0]).toContain(minato.summary);
      expect(useInlineAiStore.getState().status).toBe("diffShown");
      return;
    }
    expectBlocked();
    render(
      createElement(InlineAIToolbar, {
        editor,
        isOwner: true,
        anchorRef: { current: document.body },
        onAccept: vi.fn(),
        onReject: vi.fn(),
        onRetry: vi.fn(),
      }),
    );
    expect(
      screen.getByText(i18next.t("aiVisibility.unconfirmed")),
    ).toBeTruthy();
  },
);

it.each(["基本設定", "Phase"])(
  "本文の比較の各枠は公開の設定で扱う（%s）",
  async (mode) => {
    const input = messages(await buildBeforeChange(mode));
    expect(input.some(({ content }) => content.includes(kagari.summary))).toBe(
      true,
    );
    exclude(mode);
    const results = [await slot(input), await slot(input, 1)];
    expectBlocked();
    expect(results).toEqual([failure(), failure()]);
  },
);

it.each(["表示中", "閉じた後"])(
  "本文の比較の次の枠と再実行（%s）",
  async (mode) => {
    const input = messages(await build());
    const send = vi.fn<AbDispatcher>(async (...args) => {
      const result = await dispatch(...args);
      if (args[2].slotIndex === 0) {
        if (mode === "閉じた後") hook.unmount();
        exclude("DB");
      }
      return result;
    });
    const hook = renderHook(() =>
      useAbComparison({
        surface: "inline",
        projectId: "project",
        dispatch: send,
      }),
    );
    await act(async () => {
      await hook.result.current.run({ messages: input }, [
        { id: "first", config: {} },
        { id: "second", config: { promptVariant: "追記" } },
      ]);
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0].at(-1)?.content).toBe("追記");
    expect(sent[0]).toContain(kagari.summary);
    const rerun = await slot(input);
    expect(sent).toHaveLength(1);
    expect(await send.mock.results[1].value).toEqual(failure());
    expect(rerun).toEqual(failure());
    expect(audit.beginAiAuditExecution).toHaveBeenCalledOnce();
    expect(audit.cancelAiAuditExecution).not.toHaveBeenCalled();
    expect(listen).toHaveBeenCalledTimes(3);
    expect(listeners.size).toBe(0);
    expect(recordAiUsage).toHaveBeenCalledOnce();
  },
);

it.each(["読込失敗", "行なし", "不明な値", "作品切替", "読込中の設定変更"])(
  "送信時の項目の照合（%s）",
  async (mode) => {
    const context = await build();
    readRows.mockImplementationOnce(async () => {
      if (mode === "読込失敗") throw new Error("read");
      if (mode === "行なし") return rows.slice(1);
      if (mode === "不明な値") rows[0].contextMode = "unknown";
      if (mode === "作品切替")
        usePhaseStore.setState((s) => ({ projectEpoch: s.projectEpoch + 1 }));
      const snapshot = rows.slice();
      if (mode === "読込中の設定変更") exclude("基本設定");
      return snapshot;
    });
    const result = await generate(context).catch((error: Error) => error);
    expectBlocked();
    // 文だけでなく、照合の停止であることを型の印で確かめる。
    expect(result).toMatchObject({
      message: failure().error,
      aiVisibilityUnconfirmed: true,
    });
  },
);

// 本文に言及を置いた編集器に替える。言及の項目は検出の一覧に入れず、本文の言及だけで送る。
function editorWithMention(...ids: string[]) {
  editor.destroy();
  editor = new Editor({
    extensions: [StarterKit, createCodexMentionExtension(() => {})],
    content: {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "岬で" },
            // 保存時の名前は送らず、見せてよい項目の今の名前を出す。
            ...ids.map((id) => ({
              type: "mention",
              attrs: { id, label: "保存時の名前", role: "mentioned" },
            })),
            { type: "text", text: "霧が出た。" },
          ],
        },
      ],
    },
  });
}

function buildMentionOnly() {
  return buildInlineAiContextForSend({
    editor,
    documentKey: key,
    projectTitle: "作品",
    sceneTitle: "岬",
    matchedCodexIds: [],
    codexEntries: [kagari, minato],
    projectId: "project",
    sceneId: key.id,
  });
}

it("本文の言及は、見せてよい項目の今の名前で一度送る", async () => {
  editorWithMention(kagari.id);
  const context = await buildMentionOnly();
  await generate(context);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(`岬で@${kagari.name}霧が出た。`);
  expect(sent[0]).not.toContain("保存時の名前");
});

it("本文の言及の名前を出した後に非公開へ変えたら、名前だけ外して送る", async () => {
  editorWithMention(kagari.id);
  const context = await buildMentionOnly();
  exclude("基本設定");
  await generate(context);
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toContain(kagari.name);
  expect(sent[0]).toContain("岬で霧が出た。");
});

it("組み直した文脈の言及も、送る直前に見せてよいかを確かめて一度送る", async () => {
  editorWithMention(kagari.id);
  const first = await buildMentionOnly();
  const rebuilt = await rebuildInlineAiContextForSend(
    first,
    [kagari, minato],
    key,
  );
  await generate(rebuilt);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(`岬で@${kagari.name}霧が出た。`);
});

it("組み直した文脈でも、言及の名前を出した後に非公開へ変えたら、名前だけ外して送る", async () => {
  editorWithMention(kagari.id);
  const first = await buildMentionOnly();
  const rebuilt = await rebuildInlineAiContextForSend(
    first,
    [kagari, minato],
    key,
  );
  exclude("基本設定");
  await generate(rebuilt);
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toContain(kagari.name);
  expect(sent[0]).toContain("岬で霧が出た。");
});

it("最初から非公開の項目の言及は、名前を出さず送信を止めない", async () => {
  rows[1] = { ...minato, contextMode: "hidden" };
  updateStore();
  editorWithMention(minato.id);
  const context = await buildMentionOnly();
  await generate(context);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("岬で霧が出た。");
  expect(sent[0]).not.toContain(minato.name);
  expect(sent[0]).not.toContain(minato.summary);
});

// 非 inline の経路（ビート）も、送る直前の判定に従う。
const beatPrompt = (mentionIds: string[]) => {
  const prompt = [{ role: "user" as const, content: "岬" }];
  setInlineAiCodexSources(prompt[0], {
    summaries: new Map(),
    mentionIds,
    projectId: "project",
    sceneId: key.id,
  });
  return prompt;
};

it("ビートの経路で、見せてよい言及は一度送る", async () => {
  const result = await streamInlineAiText(beatPrompt([kagari.id]), {
    auditPathId: "beat_alternative",
  });
  expect(result).toMatchObject({ ok: true });
  expect(sent).toHaveLength(1);
});

it("ビートの経路の言及も、送る直前に見せてよくなくなれば送らない", async () => {
  exclude("基本設定");
  const result = await streamInlineAiText(beatPrompt([kagari.id]), {
    auditPathId: "beat_alternative",
  });
  expect(sent).toHaveLength(0);
  expect(result).toMatchObject(failure());
});

it("選択とカーソルの文には、言及の保存時の名前を出さない", async () => {
  rows[1] = { ...minato, contextMode: "hidden" };
  updateStore();
  editorWithMention(kagari.id, minato.id);
  editor.commands.setTextSelection({
    from: 1,
    to: editor.state.doc.content.size - 1,
  });
  const selected = await buildMentionOnly();
  expect(selected.selectedText).toBeDefined();
  expect(selected.selectedText).not.toContain("保存時の名前");
  expect(selected.selectedText).not.toContain(minato.name);
  // 言及の文字は選択の文に出ない（従来どおり。本文の文字だけ）。
  expect(selected.selectedText).toBe("岬で霧が出た。");
  editor.commands.setTextSelection(4);
  const cursor = await buildMentionOnly();
  expect(cursor.cursorContext).toBeDefined();
  expect(cursor.cursorContext).not.toContain("保存時の名前");
  expect(cursor.cursorContext).not.toContain(minato.name);
});

it("時期の作成中は送信せず、作成後の再試行は一度だけ送る", async () => {
  const context = await build();
  let save!: () => void;
  vi.mocked(createPhase).mockReturnValueOnce(
    new Promise((resolve) => {
      save = () => resolve(phase);
    }),
  );
  const creation = usePhaseStore.getState().createPhase(phase);
  try {
    await expect(generate(context)).rejects.toBeInstanceOf(
      AiVisibilityUnconfirmedError,
    );
    expect(sent).toHaveLength(0);
  } finally {
    save();
    await creation;
    useGlobalHistoryStore.getState().clear();
  }
  await generate(context);
  expect(sent).toHaveLength(1);
});

it.each(["渡し方", "名前"])(
  "監査待ちに項目の%sを変えた場合の送信",
  async (change) => {
    vi.mocked(audit.markAiAuditDispatched).mockImplementationOnce(async () => {
      if (change === "渡し方") rows[0].contextMode = "suppress";
      else rows[0].name = "別名";
      updateStore();
    });
    const result = generate(await build());
    if (change === "渡し方") {
      await expect(result).rejects.toBeInstanceOf(AiVisibilityUnconfirmedError);
      expect(sent).toHaveLength(0);
    } else {
      await result;
      expect(sent).toHaveLength(1);
    }
  },
);

it.each(["項目の保存中", "Phase の保存中", "項目の未確認", "Phase の未確認"])(
  "項目と Phase の保存状態を照合する（%s）",
  async (mode) => {
    phases = [phase];
    updateStore();
    const context = await build();
    if (mode === "項目の保存中") release.push(beginEntryExclusion(kagari.id));
    if (mode === "Phase の保存中") release.push(beginPhaseExclusion(phase.id));
    if (mode === "項目の未確認") markEntryUnverified(kagari.id);
    if (mode === "Phase の未確認") markPhaseUnverified(phase.id);
    const result = await slot(messages(context));
    expectBlocked();
    expect(result).toEqual(failure());
  },
);

it.each([
  ["監査", "基本設定"],
  ["監査", "保存中"],
  ["IPC", "Phase"],
  ["IPC", "保存中"],
])("%s 待ちの公開の設定を送出時に扱う（%s）", async (stage, change) => {
  const context = await build();
  let resume!: () => void;
  busy = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const pending =
    stage === "IPC"
      ? Array.from({ length: 4 }, () => invoke("busy_mutation"))
      : [];
  if (stage === "監査")
    vi.mocked(audit.markAiAuditDispatched).mockReturnValueOnce(busy);
  const result = generateInlineAi(command, context, vi.fn()).catch(
    (error: Error) => error,
  );
  try {
    if (stage === "監査") {
      await vi.waitFor(
        () => expect(audit.markAiAuditDispatched).toHaveBeenCalledOnce(),
        { timeout: 5000 },
      );
    } else {
      await vi.waitFor(
        () =>
          expect(vi.mocked(invoke).mock.calls.map(([cmd]) => cmd)).toContain(
            "send_inline_ai_stream",
          ),
        { timeout: 5000 },
      );
    }
    if (change === "保存中") release.push(beginEntryExclusion(kagari.id));
    else exclude(change);
    expect(sent).toHaveLength(0);
  } finally {
    resume();
    await Promise.all(pending);
  }
  expect(await result).not.toBeInstanceOf(InlineAiPhaseBodyBlockedError);
  if (stage === "監査" && change === "基本設定") {
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain(kagari.summary);
    expect(sent[0]).toContain(minato.summary);
    expect(audit.cancelAiAuditExecution).toHaveBeenCalledOnce();
    expect(audit.completeAiAuditExecution).toHaveBeenCalledOnce();
    expect(listeners.size).toBe(0);
    return;
  }
  expectBlocked(true);
  expect(await result).toMatchObject({
    message: failure().error,
    aiVisibilityUnconfirmed: true,
  });
});

it("提供元の失敗は、照合の停止の種類を付けず従来の文の扱いのまま", async () => {
  providerError = "provider failed";
  const projection = {
    keyRef: { current: "scene" },
    readyRef: { current: true },
    documentKeyRef: { current: key },
  };
  const { result } = renderHook(() =>
    useInlineAiDiff(editor, null, projection),
  );
  const context = await buildBeforeChange("基本設定");
  await act(() => result.current.generate(command, context));
  expect(useInlineAiStore.getState().status).toBe("error");
  expect(useInlineAiStore.getState().errorKind).toBeNull();
});

it("Phase で公開した要約は平文が同じ時に送る", async () => {
  const context = await build();
  exclude("基本設定");
  phases = [
    { ...phase, contextModeOverride: "mentioned", summaryOverride: "別の文" },
  ];
  updateStore();
  const result = await slot(messages(context));
  expectBlocked();
  expect(result).toEqual(failure());
  phases[0].summaryOverride = ` ${kagari.summary} `;
  expect(await slot(messages(context))).toMatchObject({ ok: true });
  expect(sent).toHaveLength(1);
});

it.each(["生成", "比較"])(
  "要約の控えのない要求を判別する（%s）",
  async (path) => {
    const context = { ...(await build()) };
    if (path === "生成")
      await expect(generate(context)).rejects.toThrow(failure().error);
    else expect(await slot(messages(context))).toEqual(failure());
    expectBlocked();
  },
);

it("公開のままなら生成と比較で同じ文を一度ずつ送る", async () => {
  const context = await build();
  await generate(context);
  expect(await slot(messages(context))).toMatchObject({ ok: true });
  expect(sent).toHaveLength(2);
  expect(sent[0]).toBe(sent[1]);
  expect(sent[0]).toContain(kagari.summary);
  expect(sent[0]).toContain(minato.summary);
});

it.each(["行なし", "ビート"])(
  "要約を読まずに一度だけ送る（%s）",
  async (path) => {
    if (path === "行なし") await generate(await build([]));
    else
      await streamInlineAiText([{ role: "user", content: "岬" }], {
        auditPathId: "beat_alternative",
      });
    expect(readRows).not.toHaveBeenCalled();
    expect(readPhases).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
  },
);

it("作り直した要求はその時点の項目で組み立てる", async () => {
  let attempt = 0;
  const context = await new Promise<InlineAiContext>((resolve) =>
    sendWhenFresh({
      capture: () => ++attempt,
      build: (n) => build([n === 1 ? kagari : minato]),
      isFresh: (n) => n === 2,
      run: resolve,
    }),
  );
  exclude("基本設定");
  await generate(context);
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toContain(kagari.summary);
  expect(sent[0]).toContain(minato.summary);
});

it("送信中に設定のない Phase が読み込まれても一度だけ送る", async () => {
  usePhaseStore.setState({ phasesByEntry: {} });
  vi.mocked(audit.markAiAuditDispatched).mockImplementationOnce(async () => {
    phases = [phase];
    rows[0] = {
      ...kagari,
      name: "カガリ",
      summary: "鍵",
      contextMode: "always",
    };
    updateStore();
  });
  await generate(await build());
  expect(sent).toHaveLength(1);
});

it.each([" ", "字".repeat(3000)])(
  "要約の行を出した項目だけを扱う（%#）",
  async (summary) => {
    const context = await build([minato, { ...kagari, summary }]);
    exclude("基本設定");
    await generate(context);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(minato.summary);
    expect(sent[0]).not.toContain(kagari.name);
  },
);

const phaseSummary = "SAMPLE-PHASE-9D1E 岬の鍵は Phase の文";
/** 保存の順を入れ替えた 2 通り（基本設定を公開にする保存と、Phase を除外にする保存）。 */
const saveOrders = [
  ["基本設定を先に公開へ", ["基本設定", "Phase"]],
  ["Phase を先に除外へ", ["Phase", "基本設定"]],
] as const;

/** 基本設定は非公開で、この場面の Phase だけが別の要約を公開している。 */
function buildPhaseReleased() {
  rows[0].contextMode = "hidden";
  phases = [
    {
      ...phase,
      contextModeOverride: "mentioned",
      summaryOverride: phaseSummary,
    },
  ];
  updateStore();
  return build();
}

/** 1 回の保存を反映する（DB の行と store を同時に変える）。 */
function save(step: "基本設定" | "Phase") {
  if (step === "基本設定") rows[0] = { ...kagari, contextMode: "mentioned" };
  else
    phases = [
      {
        ...phase,
        contextModeOverride: "hidden",
        summaryOverride: phaseSummary,
      },
    ];
  updateStore();
}

function expectNoReleasedText() {
  expect(sent.some((text) => text.includes(phaseSummary))).toBe(false);
  expect(sent.some((text) => text.includes(kagari.name))).toBe(false);
}

it.each(saveOrders)(
  "再試行は Phase で解除された文を、解除が続く時だけ送る（%s）",
  async (_label, order) => {
    const projection = {
      keyRef: { current: "scene" },
      readyRef: { current: true },
      documentKeyRef: { current: key },
    };
    const { result } = renderHook(() =>
      useInlineAiDiff(editor, null, projection),
    );
    const context = await buildPhaseReleased();
    await act(() => result.current.generate(command, context));
    expect(useInlineAiStore.getState().status).toBe("diffShown");
    expect(sent).toHaveLength(1);
    expect(sent.pop()).toContain(phaseSummary);
    vi.clearAllMocks();
    for (const step of order) save(step);
    vi.useFakeTimers();
    await act(async () => {
      await result.current.retry();
      await vi.advanceTimersByTimeAsync(50);
    });
    vi.useRealTimers();
    await vi.waitFor(
      () =>
        expect(useInlineAiStore.getState().status).toMatch(
          /^(diffShown|error)$/,
        ),
      { timeout: 5000 },
    );
    expectNoReleasedText();
    expectBlocked();
    expect(useInlineAiStore.getState().status).toBe("error");
  },
);

it.each(saveOrders)(
  "本文の比較の各枠は Phase で解除された文を、解除が続く時だけ送る（%s）",
  async (_label, order) => {
    const input = messages(await buildPhaseReleased());
    expect(input.some(({ content }) => content.includes(phaseSummary))).toBe(
      true,
    );
    for (const step of order) save(step);
    const results = [await slot(input), await slot(input, 1)];
    expectNoReleasedText();
    expectBlocked();
    expect(results).toEqual([failure(), failure()]);
  },
);

it("Phase で解除された文は、変えなければ本文の比較で送る", async () => {
  const input = messages(await buildPhaseReleased());
  expect(await slot(input)).toMatchObject({ ok: true });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(phaseSummary);
  expect(sent[0]).toContain(kagari.name);
});

it.each(["生成", "比較"])(
  "読めない概要は印のまま照合を通って送る（%s）",
  async (path) => {
    // 照合が文を比べるのは Phase で解除した項目。基本の概要の項目も 1 つ混ぜる。
    rows[0].contextMode = "hidden";
    rows[1] = { ...rows[1], summary: unreadableSummary };
    phases = [
      {
        ...phase,
        contextModeOverride: "mentioned",
        summaryOverride: unreadableSummary,
      },
    ];
    updateStore();
    const context = await build([kagari, rows[1]]);
    if (path === "生成") await generate(context);
    else expect(await slot(messages(context))).toMatchObject({ ok: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`- ${kagari.name}: ${unreadableMark}`);
    expect(sent[0]).toContain(`- ${minato.name}: ${unreadableMark}`);
    expect(sent[0]).not.toContain("TEXT-7Q2");
    expect(sent[0]).not.toContain(kagari.summary);
  },
);

it("英語の作品で読めない概要は英語の印のまま照合を通って送る", async () => {
  const language = useSettingsStore.getState().projectLanguage;
  useSettingsStore.setState({ projectLanguage: "en" });
  try {
    // 日本語の試験と同じく、Phase で解除した項目と基本の概要の項目を 1 つずつ混ぜる。
    rows[0].contextMode = "hidden";
    rows[1] = { ...rows[1], summary: unreadableSummary };
    phases = [
      {
        ...phase,
        contextModeOverride: "mentioned",
        summaryOverride: unreadableSummary,
      },
    ];
    updateStore();
    const context = await build([kagari, rows[1]]);
    await generateInlineAi(command, context, vi.fn(), undefined, "en", key);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`- ${kagari.name}: ${englishMark}`);
    expect(sent[0]).toContain(`- ${minato.name}: ${englishMark}`);
    expect(sent[0]).not.toContain(unreadableMark);
    expect(sent[0]).not.toContain("TEXT-7Q2");
    expect(sent[0]).not.toContain(kagari.summary);
  } finally {
    useSettingsStore.setState({ projectLanguage: language });
  }
});

it("読めない概要を持つ項目のビートは印のまま送る", async () => {
  rows[0].contextMode = "hidden";
  phases = [
    {
      ...phase,
      contextModeOverride: "mentioned",
      summaryOverride: unreadableSummary,
    },
  ];
  updateStore();
  useCodexStore.setState({
    entries: [kagari, { ...minato, summary: unreadableSummary }] as never,
  });
  useCodexHighlightStore.setState({
    matchedEntryIds: [kagari.id, minato.id],
  });
  const beatEditor = new Editor({
    extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
    content: "<p>岬の灯台に霧が出た。</p>",
  });
  try {
    beatEditor
      .chain()
      .focus("end")
      .insertContent({
        type: "sceneBeat",
        attrs: { id: "b1", beatType: "free", pov: null, collapsed: false },
        content: [{ type: "text", text: "灯台へ向かう" }],
      })
      .run();
    const built = await buildBeatContextForGeneration(
      beatEditor,
      "b1",
      key.id,
      "project",
    );
    if (!built.ok) throw new Error(built.reason);
    const input = bindInlineAiPrompt(buildBeatMessages(built.ctx), key);
    expect(
      await streamBeatText(input, { auditPathId: "beat_alternative" }),
    ).toMatchObject({ ok: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`- ${kagari.name}: ${unreadableMark}`);
    expect(sent[0]).toContain(`- ${minato.name}: ${unreadableMark}`);
    expect(sent[0]).not.toContain("TEXT-7Q2");
    expect(sent[0]).not.toContain(kagari.summary);
  } finally {
    beatEditor.destroy();
    useCodexStore.setState({ entries: [] });
    useCodexHighlightStore.setState({ matchedEntryIds: [] });
  }
});

it.each([
  ["always", "mentioned", 0],
  ["always", "suppress", 0],
  ["mentioned", "suppress", 0],
  ["mentioned", "always", 1],
  ["suppress", "always", 1],
  ["suppress", "mentioned", 1],
] as const)(
  "監査待ちの渡し方 %s → %s で送信は %i 回",
  async (from, to, count) => {
    rows[0].contextMode = from;
    updateStore();
    vi.mocked(audit.markAiAuditDispatched).mockImplementationOnce(async () => {
      rows[0].contextMode = to;
      updateStore();
    });
    const result = generate(await build());
    if (count) await result;
    else
      await expect(result).rejects.toBeInstanceOf(AiVisibilityUnconfirmedError);
    expect(sent).toHaveLength(count);
  },
);

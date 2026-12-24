// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { createInlineAbDispatcher } from "@/features/ab-test/abDispatchers";
import {
  applyPromptVariant,
  type AbMessage,
} from "@/features/ab-test/abHarness";
import * as audit from "@/features/ai-audit/api";
import * as policy from "@/features/ai-policy/policyGuard";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { useCodexStore } from "@/features/codex/codexStore";
import * as phaseApi from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { invoke } from "@/lib/tauri";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import type { DocumentKey } from "../document/documentKey";
import { buildAbMessages } from "./abSubmit";
import { generateInlineAi } from "./inlineAiApi";
import { buildInlineAiContextForSend } from "./inlineAiContext";
import {
  bindInlineAiPrompt,
  InlineAiPhaseBodyBlockedError,
  recordLoadedPhaseBodySource,
} from "./inlineAiPhaseBody";
import { sendInlineAiStream } from "./inlineAiStreaming";
import type { InlineAiContext } from "./inlineAiTypes";
import { sendWhenFresh } from "./sendWhenFresh";

vi.mock("@/lib/tauri", { spy: true });
const getEntry = vi.hoisted(() =>
  vi.fn(async () => ({ contextMode: "always" })),
);
vi.mock("@/features/codex/api", () => ({ getCodexEntry: getEntry }));
vi.mock("@/features/tree/api", () => ({
  getNode: async (id: string) => ({
    nodeType: id === "note" ? "note" : "scene",
    contextMode: "always",
  }),
}));
vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: vi.fn(async (input) => ({
    ...input,
    expectedWorkspacePath: "/test.gdx",
    operationId: "operation",
    executionId: crypto.randomUUID(),
    parentExecutionId: null,
    startedAt: 1,
  })),
  markAiAuditDispatched: vi.fn(),
  completeAiAuditExecution: vi.fn(),
  failAiAuditExecution: vi.fn(),
  cancelAiAuditExecution: vi.fn(),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));

const key = { kind: "codex", id: "entry", phaseId: "P" } as const;
const command = {
  id: "continue",
  label: "続ける",
  description: "",
  mode: "insert",
  needsSelection: false,
} as const;
const stream = "send_inline_ai_stream";
const stages = ["開始の前", "監査待ち", "IPC 待ち"] as const;
const mark = vi.mocked(audit.markAiAuditDispatched);
const listeners = new Map<(payload: unknown) => void, string>();
const sent: string[] = [];
let editor: Editor;
let rows: phaseApi.CodexEntryPhase[];
let busy: Promise<void> | undefined;
// bridge の db_execute が返す行。未設定なら従来どおり何も返さない。
let dbRows: Record<string, unknown>[] | undefined;

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

function setRows(next: typeof rows) {
  rows = next;
  usePhaseStore.setState({ phasesByEntry: { entry: rows } });
}

function save() {
  setRows(
    rows.map((p) =>
      p.id === key.phaseId ? { ...p, contentOverride: editor.getText() } : p,
    ),
  );
}

function hide(id = "S") {
  setRows(
    rows.map((p) =>
      p.id === id ? { ...p, contextModeOverride: "hidden" } : p,
    ),
  );
}

// drizzle は行の値を列の定義の順で受けるので、キーはその順に並べる。
function dbRow(p: phaseApi.CodexEntryPhase) {
  return {
    id: p.id,
    entry_id: p.entryId,
    anchor_node_id: p.anchorNodeId,
    label: p.label,
    summary_override: p.summaryOverride,
    content_override: p.contentOverride,
    context_mode_override: p.contextModeOverride,
    created_at: p.createdAt,
    updated_at: p.updatedAt,
    version: p.version,
  };
}

function build(documentKey: DocumentKey = key) {
  return buildInlineAiContextForSend({
    editor,
    documentKey,
    projectTitle: "作品",
    sceneTitle: "項目",
    matchedCodexIds: [],
    codexEntries: [],
  });
}

function compare(messages: AbMessage[]) {
  return new Promise<void>((resolve, reject) => {
    void sendInlineAiStream(
      messages,
      { projectId: "project", pathId: "ab_inline" },
      {
        onTextDelta: vi.fn(),
        onDone: () => resolve(),
        onError: (_, cause) => reject(cause),
      },
    ).catch(reject);
  });
}

function counts() {
  return {
    sent: sent.length,
    begin: vi.mocked(audit.beginAiAuditExecution).mock.calls.length,
    cancel: vi.mocked(audit.cancelAiAuditExecution).mock.calls.length,
    complete: vi.mocked(audit.completeAiAuditExecution).mock.calls.length,
    fail: vi.mocked(audit.failAiAuditExecution).mock.calls.length,
    listeners: listeners.size,
    usage: vi.mocked(recordAiUsage).mock.calls.length,
  };
}

function expectBlocked(result: unknown, started = true, stopped = false) {
  expect(counts()).toEqual({
    sent: 0,
    begin: +started,
    cancel: +started,
    complete: 0,
    fail: 0,
    listeners: 0,
    usage: 0,
  });
  if (stopped) expect(result).toMatchObject({ stopReason: "stopped" });
  else expect(result).toBeInstanceOf(InlineAiPhaseBodyBlockedError);
}

beforeEach(() => {
  vi.clearAllMocks();
  mark.mockReset();
  listeners.clear();
  sent.length = 0;
  dbRows = undefined;
  editor = new Editor({ extensions: [StarterKit], content: "<p>本文</p>" });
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
  useCodexStore.setState({
    completionTargets: [
      {
        id: key.id,
        name: "項目",
        type: "character",
        aliases: null,
        excludedAliases: null,
        contextMode: "always",
      },
    ],
  });
  const ids = ["Q", "S", "P"];
  usePhaseStore
    .getState()
    .recomputeSceneOrder(
      ids.map((id, n) => makeNodeData({ id, sortOrder: `a${n}` })),
    );
  setRows(
    ids.map((id) => ({
      id,
      entryId: key.id,
      anchorNodeId: id,
      label: id,
      contextModeOverride: "always",
      contentOverride: id === "P" ? null : "本文",
      summaryOverride: null,
      version: 0,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    })),
  );
  recordLoadedPhaseBodySource(key, "S");
  vi.spyOn(phaseApi, "getPhase")
    .mockReset()
    .mockImplementation(async (id) => rows.find((p) => p.id === id));
  vi.stubGlobal("grimodex", {
    shell: "electron",
    listen(event: string, handler: (payload: unknown) => void) {
      listeners.set(handler, event);
      return () => listeners.delete(handler);
    },
    async invoke(cmd: string, args: { streamId: string; params?: unknown[] }) {
      if (cmd === "busy_mutation") await busy;
      if (cmd === "db_execute" && dbRows)
        return {
          ok: true,
          value: { rows: dbRows.filter((row) => row.id === args.params?.[0]) },
        };
      if (cmd === stream) {
        sent.push(args.streamId);
        for (const [handler, event] of listeners) {
          if (event === "inline-ai:stream-done")
            handler({ streamId: args.streamId, stop_reason: "end_turn" });
        }
      }
      return { ok: true, value: undefined };
    },
  });
});

afterEach(() => {
  editor.destroy();
  usePhaseStore.setState(usePhaseStore.getInitialState());
  useCodexStore.setState({ completionTargets: [] });
  publishCurrentProjectId(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(["生成", "比較"])("%s", (path) => {
  function start(
    context: InlineAiContext,
    documentKey: DocumentKey = key,
    signal?: AbortSignal,
  ) {
    const result =
      path === "生成"
        ? generateInlineAi(command, context, vi.fn(), signal, "ja", documentKey)
        : compare(
            bindInlineAiPrompt(
              buildAbMessages(command, context, "ja"),
              documentKey,
            ),
          );
    return result.catch((error: unknown) => error);
  }

  describe("送る前に保存済みの段階の設定を読み直す", () => {
    beforeEach(save);

    function readPhase(read: typeof phaseApi.getPhase) {
      vi.mocked(phaseApi.getPhase).mockImplementation(async (id) =>
        id === key.phaseId ? read(id) : rows.find((p) => p.id === id),
      );
    }

    it.each(["非表示", "行なし", "別の項目", "不明な値", "読取失敗"])(
      "保存済みの設定が非表示・行なし・別の項目・不明な値・読取失敗のときは送らない（%s）",
      async (mode) => {
        const phase = rows.find((p) => p.id === key.phaseId)!;
        readPhase(async () => {
          if (mode === "読取失敗") throw new Error(mode);
          if (mode === "行なし") return undefined;
          if (mode === "別の項目") return { ...phase, entryId: "other" };
          return {
            ...phase,
            contextModeOverride: mode === "非表示" ? "hidden" : "unknown",
          };
        });
        expectBlocked(await start(await build()));
        expect(phaseApi.getPhase).toHaveBeenCalledWith("P");
      },
    );

    it("窓と保存済みの設定が見えるときは送る", async () => {
      await start(await build());
      expect(counts().sent).toBe(1);
      expect(phaseApi.getPhase).toHaveBeenCalledWith("P");
    });

    async function duringRead(change: () => void, signal?: AbortSignal) {
      const pending = gate();
      const phase = rows.find((p) => p.id === key.phaseId);
      readPhase(async () => {
        await pending.wait;
        return phase;
      });
      const result = start(await build(), key, signal);
      try {
        await vi.waitFor(
          () => expect(phaseApi.getPhase).toHaveBeenCalledWith("P"),
          { timeout: 1000 },
        );
        change();
      } finally {
        pending.release();
      }
      return result;
    }

    if (path === "生成") {
      it("読み直しの間に中止されたら送らない", async () => {
        const controller = new AbortController();
        const result = await duringRead(
          () => controller.abort(),
          controller.signal,
        );
        await vi.waitFor(
          () => expect(audit.cancelAiAuditExecution).toHaveBeenCalledOnce(),
          { timeout: 1000 },
        );
        expectBlocked(result, true, true);
      });
    }

    it("読み直しの間に窓で非表示にしたら送らない", async () => {
      expectBlocked(await duringRead(() => hide("P")));
    });
  });

  async function interrupt(
    stage: (typeof stages)[number],
    change: () => void,
    saveAtAudit = false,
  ) {
    const context = await build();
    if (stage === "開始の前") {
      change();
      return start(context);
    }
    const auditGate = gate();
    const queue = gate();
    busy = queue.wait;
    const pending =
      stage === "IPC 待ち"
        ? Array.from({ length: 4 }, () => invoke("busy_mutation"))
        : [];
    mark.mockReturnValueOnce(auditGate.wait);
    const result = start(context);
    try {
      await vi.waitFor(() => expect(mark).toHaveBeenCalledOnce());
      if (saveAtAudit) save();
      if (stage === "IPC 待ち") {
        auditGate.release();
        await vi.waitFor(() =>
          expect(vi.mocked(invoke).mock.calls.map(([cmd]) => cmd)).toContain(
            stream,
          ),
        );
        expect(sent).toHaveLength(0);
      }
      change();
    } finally {
      auditGate.release();
      queue.release();
      await Promise.all(pending);
    }
    return result;
  }

  it.each(stages)(
    "参照元の設定の確認：保存→非表示→送信（%s）",
    async (stage) => {
      expectBlocked(
        await interrupt(stage, () => {
          save();
          hide();
        }),
        stage !== "開始の前",
      );
    },
  );

  it.each(stages)(
    "参照元の設定の確認：非表示→保存→送信（%s）",
    async (stage) => {
      expectBlocked(
        await interrupt(stage, () => {
          hide();
          save();
        }),
        stage !== "開始の前",
      );
    },
  );

  it("参照元の設定の確認：送信の直前の非表示", async () => {
    expectBlocked(await interrupt("IPC 待ち", hide, true));
  });

  describe.each(["保存済み", "継承中"])("%s", (state) => {
    it.each(["非表示", "不明な値", "行なし", "読取失敗", "別項目"])(
      "保存済みの設定の確認：%s",
      async (mode) => {
        const context = await build();
        if (state === "保存済み") save();
        const source = rows.find((p) => p.id === "S")!;
        const read = vi.mocked(phaseApi.getPhase);
        if (mode === "読取失敗")
          read.mockRejectedValueOnce(new Error("読取失敗"));
        else if (mode === "行なし") read.mockResolvedValueOnce(undefined);
        else
          read.mockResolvedValueOnce(
            mode === "別項目"
              ? { ...source, entryId: "other" }
              : {
                  ...source,
                  contextModeOverride: mode === "非表示" ? "hidden" : "unknown",
                },
          );
        expectBlocked(await start(context));
      },
    );
  });

  it.each(["store の非表示", path === "生成" ? "中止" : "比較の方針オフ"])(
    "読み直しの間の%s",
    async (change) => {
      const context = await build();
      save();
      const read = gate();
      const source = rows.find((p) => p.id === "S");
      vi.mocked(phaseApi.getPhase).mockImplementationOnce(async () => {
        await read.wait;
        return source;
      });
      const controller = new AbortController();
      const result = start(context, key, controller.signal);
      await vi.waitFor(() =>
        expect(phaseApi.getPhase).toHaveBeenCalledWith("S"),
      );
      if (change === "中止") controller.abort();
      else if (change === "比較の方針オフ")
        vi.spyOn(policy, "isAiFeatureBlockedByPolicy").mockReturnValue(true);
      else
        usePhaseStore.setState({
          phasesByEntry: {
            entry: rows.map((p) =>
              p.id === "S" ? { ...p, contextModeOverride: "hidden" } : p,
            ),
          },
        });
      read.release();
      const outcome = await result;
      if (change === "中止")
        await vi.waitFor(() =>
          expect(audit.cancelAiAuditExecution).toHaveBeenCalledOnce(),
        );
      expectBlocked(outcome, true, change === "中止");
    },
  );

  it.each(["S", "Q"])(
    "読み込んだ本文の参照元と、解決した参照元のどちらでも確かめる（%s）",
    async (id) => {
      recordLoadedPhaseBodySource(key, "Q");
      expectBlocked(
        await interrupt("監査待ち", () => {
          save();
          hide(id);
        }),
      );
    },
  );

  it.each(["S", "Q"])("参照元の削除も確かめる（%s）", async (id) => {
    recordLoadedPhaseBodySource(key, "Q");
    expectBlocked(
      await interrupt("監査待ち", () => {
        save();
        setRows(rows.filter((p) => p.id !== id));
      }),
    );
  });

  it("同じ操作の中で作り直した要求も、最初の参照元を確かめる", async () => {
    const auditGate = gate();
    mark.mockReturnValueOnce(auditGate.wait);
    let attempt = 0;
    const result = new Promise<unknown>((resolve) => {
      sendWhenFresh({
        capture: () => ++attempt,
        build: (n) => {
          const pending = build();
          if (n === 1) save();
          return pending;
        },
        isFresh: (n) => n === 2,
        run: (context) => resolve(start(context)),
      });
    });
    await vi.waitFor(() => expect(mark).toHaveBeenCalledOnce());
    hide();
    auditGate.release();
    expectBlocked(await result);
  });

  it.each(stages)(
    "公開のままなら、保存の後も一度だけ送る（%s）",
    async (stage) => {
      await interrupt(stage, save);
      expect(phaseApi.getPhase).toHaveBeenCalledWith("S");
      expect(counts()).toMatchObject({
        sent: 1,
        complete: 1,
        cancel: 0,
        listeners: 0,
      });
    },
  );

  it("保存の後に始めた別の要求は送る", async () => {
    const auditGate = gate();
    mark
      .mockReturnValueOnce(auditGate.wait)
      .mockReturnValueOnce(auditGate.wait);
    const a = start(await build());
    await vi.waitFor(() => expect(mark).toHaveBeenCalledOnce());
    save();
    const b = start(await build());
    await vi.waitFor(() => expect(mark).toHaveBeenCalledTimes(2));
    hide();
    auditGate.release();
    const [first, second] = await Promise.all([a, b]);
    expect(counts()).toMatchObject({
      sent: 1,
      begin: 2,
      cancel: 1,
      complete: 1,
      fail: 0,
      listeners: 0,
    });
    expect(sent).toEqual([mark.mock.calls[1][0].executionId]);
    expect(first).toBeInstanceOf(InlineAiPhaseBodyBlockedError);
    expect(second).not.toBeInstanceOf(Error);
  });

  it.each([
    ["場面", { kind: "tree", id: "scene", storage: "database" }],
    ["ノート", { kind: "tree", id: "note", storage: "database" }],
    ["スニペット", { kind: "snippet", id: "snippet" }],
    ["年表の出来事", { kind: "chronicle-event", id: "event" }],
    ["項目の本体", { ...key, phaseId: null }],
  ] as const)(
    "段階のない文書は項目のときだけ公開設定を読み直して送る（%s）",
    async (_, documentKey) => {
      await start(await build(documentKey), documentKey);
      expect(counts()).toMatchObject({
        sent: 1,
        cancel: 0,
        complete: 1,
        listeners: 0,
      });
      expect(phaseApi.getPhase).not.toHaveBeenCalled();
      expect(getEntry).toHaveBeenCalledTimes(
        documentKey.kind === "codex" ? 1 : 0,
      );
    },
  );
});

it("準備の間に参照元を非表示にして保存しても、準備の最後の確認で止める", async () => {
  // 準備の同期の区間で参照元を控えてから、待ちの間に非表示にして保存する。
  const pending = build();
  save();
  hide();
  await expect(pending).rejects.toBeInstanceOf(InlineAiPhaseBodyBlockedError);
});

it("公開の参照元は、実際の DB の読みを通しても送れる", async () => {
  vi.mocked(phaseApi.getPhase).mockRestore();
  dbRows = rows.filter((p) => p.id === "S" || p.id === "P").map(dbRow);
  const context = await build();
  await generateInlineAi(command, context, vi.fn(), undefined, "ja", key);
  expect(counts()).toMatchObject({
    sent: 1,
    complete: 1,
    cancel: 0,
    listeners: 0,
  });
  expect(vi.mocked(invoke).mock.calls).toContainEqual([
    "db_execute",
    expect.objectContaining({
      sql: expect.stringContaining("codex_entry_phases"),
      params: ["S"],
    }),
  ]);
});

it.each(["送信口", "dispatcher"])(
  "比較の残りの枠と再実行も、開いた時の参照元を確かめる（%s）",
  async (path) => {
    const messages = bindInlineAiPrompt(
      buildAbMessages(command, await build(), "ja"),
      key,
    );
    const dispatch = createInlineAbDispatcher("project");
    async function slot(index: number) {
      const input = applyPromptVariant(messages, index ? "追記" : undefined);
      if (path === "送信口")
        return compare(input).then(
          () => true,
          () => false,
        );
      return (
        await dispatch(
          input,
          {},
          {
            operationId: "operation",
            projectId: "project",
            expectedWorkspacePath: "/test.gdx",
            slotIndex: index,
            configFingerprint: String(index),
          },
        )
      ).ok;
    }
    expect(await slot(0)).toBe(true);
    expect(sent).toHaveLength(1);
    save();
    hide();
    const rest = [await slot(1), await slot(0)];
    expect(counts()).toEqual({
      sent: 1,
      begin: 1,
      complete: 1,
      cancel: 0,
      fail: 0,
      listeners: 0,
      usage: path === "送信口" ? 0 : 1,
    });
    expect(rest).toEqual([false, false]);
  },
);

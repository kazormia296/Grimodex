// @vitest-environment happy-dom
/**
 * Electron 分岐（設計書 §3.4 / §5.2、Phase 2 S5）:
 * ① isTauri → isElectron → browser-mock のディスパッチ順
 * ② envelope 解封が typed error になりつつ旧文字列表示を保つこと
 * ③ read-only allowlist と AgentRun 通知に caller timeout が適用されること
 * ④ listen / emit のブリッジ写像
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

type AnyWindow = Record<string, unknown>;

function bridgeMock(overrides: Record<string, unknown> = {}) {
  return {
    shell: "electron",
    invoke: vi.fn().mockResolvedValue({ ok: true, value: null }),
    listen: vi.fn().mockReturnValue(() => {}),
    emit: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function installBridge(overrides: Record<string, unknown> = {}) {
  const bridge = bridgeMock(overrides);
  (window as unknown as AnyWindow).grimodex = bridge;
  return bridge;
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  delete (window as unknown as AnyWindow).__TAURI_INTERNALS__;
  delete (window as unknown as AnyWindow).grimodex;
  vi.useRealTimers();
});

describe("isElectron", () => {
  it("window.grimodex が在れば true / 無ければ false", async () => {
    const { isElectron } = await import("./tauri");
    expect(isElectron()).toBe(false);
    installBridge();
    expect(isElectron()).toBe(true);
  });
});

describe("invoke のディスパッチ順（isTauri → isElectron → browser-mock）", () => {
  it("両方在るときは Tauri が勝つ", async () => {
    (window as unknown as AnyWindow).__TAURI_INTERNALS__ = {};
    const bridge = installBridge();

    const tauriInvoke = vi.fn().mockResolvedValue("tauri-result");
    vi.doMock("@tauri-apps/api/core", () => ({ invoke: tauriInvoke }));

    const { invoke } = await import("./tauri");
    await expect(invoke("some_command")).resolves.toBe("tauri-result");
    expect(tauriInvoke).toHaveBeenCalledOnce();
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it("grimodex のみ在るときは bridge.invoke に行く（browser-mock に落ちない）", async () => {
    const bridge = installBridge({
      invoke: vi.fn().mockResolvedValue({ ok: true, value: "bridge-result" }),
    });
    const { invoke } = await import("./tauri");
    await expect(invoke("some_command", { key: "v" })).resolves.toBe(
      "bridge-result",
    );
    expect(bridge.invoke).toHaveBeenCalledWith("some_command", { key: "v" });
  });

  it("どちらも無ければ従来どおり browser-mock", async () => {
    const { invoke } = await import("./tauri");
    await expect(invoke("get_global_settings")).resolves.toBeDefined();
  });
});

describe("envelope 解封 = typed error + legacy wire compatibility", () => {
  it.each(["open_workspace", "restore_backup", "restore_recovery_candidate"])(
    "%s: 型付きの当該命令の失敗だけを発行前拒否として渡す",
    async (command) => {
      const { invoke, isUnsettledSaveError } = await import("./tauri");
      const code = "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE";
      const info = {
        code,
        message: code,
        outcome: "failed",
        retryable: false,
        details: { bindingToken: "old" },
      } as const;
      const bridge = installBridge();
      for (const errorInfo of [
        info,
        undefined,
        { ...info, outcome: "unknown" },
        { ...info, retryable: true },
        { ...info, code: "WORKSPACE_SWITCHING" },
      ]) {
        bridge.invoke.mockResolvedValueOnce({
          ok: false,
          error: code,
          errorInfo,
        });
        const error: unknown = await invoke(command).catch((e: unknown) => e);
        expect(isUnsettledSaveError(error, command)).toBe(errorInfo === info);
        expect(isUnsettledSaveError(error, "another_command")).toBe(false);
        if (isUnsettledSaveError(error, command)) {
          expect(error.details).toEqual(info.details);
          expect(String(error)).toBe(code);
        }
      }
    },
  );

  it.each([
    { kind: "conflict", error: "File changed" },
    { kind: undefined, error: "EXTERNAL_MOUNT_WRITE_CONFLICT" },
  ])(
    "外部書込みの競合を専用コードで渡す（$error）",
    async ({ kind, error }) => {
      installBridge({
        invoke: vi.fn().mockResolvedValue({ ok: false, kind, error }),
      });
      const { invoke, IpcInvokeError } = await import("./tauri");
      const write = invoke("external_mount_write_file");
      await expect(write).rejects.toBeInstanceOf(IpcInvokeError);
      await expect(write).rejects.toMatchObject({
        code: "EXTERNAL_MOUNT_WRITE_CONFLICT",
        message: error,
        retryable: false,
        outcome: "failed",
      });
    },
  );

  it("legacy error 文字列を code 付き IpcInvokeError に正規化する", async () => {
    installBridge({
      invoke: vi
        .fn()
        .mockResolvedValue({ ok: false, error: "No workspace is open" }),
    });
    const { invoke, IpcInvokeError } = await import("./tauri");
    let caught: unknown = null;
    try {
      await invoke("db_execute", {
        sql: "SELECT 1",
        params: [],
        method: "all",
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(IpcInvokeError);
    expect(caught).toMatchObject({
      code: "NO_WORKSPACE_OPEN",
      message: "No workspace is open",
      retryable: true,
      outcome: "failed",
    });
    // Existing String(error).includes(...) checks keep seeing the raw message.
    expect(String(caught)).toBe("No workspace is open");
  });

  it("WORKSPACE_SWITCHING マーカーの部分一致判定（String(err)）が成立する", async () => {
    installBridge({
      invoke: vi.fn().mockResolvedValue({
        ok: false,
        error: "WORKSPACE_SWITCHING: workspace is being switched",
      }),
    });
    const { invoke, IpcInvokeError } = await import("./tauri");
    let caught: unknown = null;
    try {
      await invoke("db_execute", {
        sql: "SELECT 1",
        params: [],
        method: "all",
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(IpcInvokeError);
    expect(caught).toMatchObject({
      code: "WORKSPACE_SWITCHING",
      retryable: true,
      outcome: "failed",
    });
    expect(String(caught)).toContain("WORKSPACE_SWITCHING");
  });

  it("WORKSPACE_QUARANTINED は WORKSPACE_SWITCHING に丸めず、再試行不可の code にする", async () => {
    installBridge({
      invoke: vi.fn().mockResolvedValue({
        ok: false,
        error:
          "WORKSPACE_QUARANTINED: workspace is quarantined; DB access is rejected until restart",
      }),
    });
    const { invoke, IpcInvokeError } = await import("./tauri");
    let caught: unknown = null;
    try {
      await invoke("db_execute", {
        sql: "SELECT 1",
        params: [],
        method: "all",
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(IpcInvokeError);
    expect(caught).toMatchObject({
      code: "WORKSPACE_QUARANTINED",
      retryable: false,
      outcome: "failed",
    });
    expect(String(caught)).not.toContain("WORKSPACE_SWITCHING");
  });

  it("timelapse authority change is a non-retryable typed IPC failure", async () => {
    installBridge({
      invoke: vi.fn().mockResolvedValue({
        ok: false,
        error:
          "TIMELAPSE_APPEND_AUTHORITY_CHANGED: workspace authority changed",
        errorInfo: {
          code: "TIMELAPSE_APPEND_AUTHORITY_CHANGED",
          message:
            "TIMELAPSE_APPEND_AUTHORITY_CHANGED: workspace authority changed",
          retryable: false,
          outcome: "failed",
        },
      }),
    });
    const { invoke } = await import("./tauri");
    await expect(invoke("timelapse_append_batch", {})).rejects.toMatchObject({
      code: "TIMELAPSE_APPEND_AUTHORITY_CHANGED",
      retryable: false,
      outcome: "failed",
    });
  });

  it("NEX_EXISTENCE_SYNC_FAILED は Native が付ける符号と同じ文字列（SRD/1 HK2）", () => {
    const native = readFileSync(
      path.resolve(
        process.cwd(),
        "src-tauri/crates/grimodex-db/src/agent_writes.rs",
      ),
      "utf8",
    );
    expect(native).toContain('"NEX_EXISTENCE_SYNC_FAILED: ');
  });

  it("NEX_EXISTENCE_SYNC_FAILED は、履歴が保てるように専用の code にする", async () => {
    installBridge({
      invoke: vi.fn().mockResolvedValue({
        ok: false,
        error: "NEX_EXISTENCE_SYNC_FAILED: approval revocation was refused",
      }),
    });
    const { invoke } = await import("./tauri");
    await expect(
      invoke("db_execute", { sql: "SELECT 1", params: [], method: "all" }),
    ).rejects.toMatchObject({
      code: "NEX_EXISTENCE_SYNC_FAILED",
      retryable: true,
      outcome: "failed",
    });
  });

  it.each(["", "Error invoking remote method: "])(
    "reports added Codex content as a confirmed history refusal with prefix %j",
    async (prefix) => {
      installBridge({
        invoke: vi.fn().mockResolvedValue({
          ok: false,
          error: `${prefix}CODEX_HISTORY_CONTENT_ADDED: Codex history deletion refused`,
        }),
      });
      const { invoke } = await import("./tauri");
      await expect(
        invoke("agent_apply_undo_journal", { payload: {} }),
      ).rejects.toMatchObject({
        code: "CODEX_HISTORY_CONTENT_ADDED",
        retryable: false,
        outcome: "failed",
      });
    },
  );

  it("RERANKER_BUSYをretryableなtyped errorへ正規化する", async () => {
    installBridge({
      invoke: vi.fn().mockResolvedValue({
        ok: false,
        error: "RERANKER_BUSY: semantic reranker lane is occupied",
      }),
    });
    const { invoke, IpcInvokeError } = await import("./tauri");

    await expect(
      invoke("semantic_reranker_shadow_score", {
        requestId: "request-1",
      }),
    ).rejects.toMatchObject({
      name: IpcInvokeError.name,
      code: "RERANKER_BUSY",
      retryable: true,
      outcome: "failed",
    });
  });

  it("errorInfo があれば legacy error 文字列の推測より優先する", async () => {
    installBridge({
      invoke: vi.fn().mockResolvedValue({
        ok: false,
        error: "legacy transport message",
        errorInfo: {
          code: "WORKSPACE_SWITCHING",
          message: "workspace transition in progress",
          retryable: true,
          outcome: "failed",
        },
      }),
    });
    const { invoke } = await import("./tauri");

    await expect(invoke("db_execute")).rejects.toMatchObject({
      name: "IpcInvokeError",
      code: "WORKSPACE_SWITCHING",
      message: "legacy transport message",
      retryable: true,
      outcome: "failed",
    });
  });

  it("errorValue があれば object をそのまま reject 値にする（lint_text の LintError 契約）", async () => {
    installBridge({
      invoke: vi.fn().mockResolvedValue({
        ok: false,
        error: '{"type":"InvalidLanguage","data":"fr"}',
        errorValue: { type: "InvalidLanguage", data: "fr" },
      }),
    });
    const { invoke } = await import("./tauri");
    let caught: unknown = null;
    try {
      await invoke("lint_text", {
        blocks: [],
        language: "fr",
        scope: "paragraph",
        config: {},
      });
    } catch (e) {
      caught = e;
    }
    // formatLintError（lintStore.ts）の {type, data} 分岐がそのまま成立する形
    expect(caught).toEqual({ type: "InvalidLanguage", data: "fr" });
  });

  it("ok:true は value をそのまま resolve する", async () => {
    installBridge({
      invoke: vi
        .fn()
        .mockResolvedValue({ ok: true, value: { rows: [["こんにちは"]] } }),
    });
    const { invoke } = await import("./tauri");
    await expect(invoke("db_execute")).resolves.toEqual({
      rows: [["こんにちは"]],
    });
  });
});

describe("caller timeout policy（electron 分岐）", () => {
  it("明示された通常 read-only コマンドは 10s でタイムアウトする", async () => {
    vi.useFakeTimers();
    installBridge({
      invoke: vi.fn().mockReturnValue(new Promise(() => {})),
    });
    const { invoke } = await import("./tauri");
    const promise = invoke("validate_workspace_path", { path: "/tmp/ws" });
    const caught = promise.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(11_000);
    await expect(caught).resolves.toMatchObject({
      name: "IpcInvokeError",
      code: "IPC_TIMEOUT",
      retryable: false,
      outcome: "unknown",
      command: "validate_workspace_path",
      details: { timeoutMs: 10_000 },
    });
  });

  it("chat_agent_ir_select (chat IR) は read lane で、caller timeout は 20s（終了の上限より長い）", async () => {
    vi.useFakeTimers();
    // A mutation that never settles must not hold the chat IR call back: it is
    // a read, not a mutation.
    const bridge = installBridge({
      invoke: vi.fn().mockReturnValue(new Promise(() => {})),
    });
    const { invoke } = await import("./tauri");
    void invoke("narrative_scene_body_declaration_declare").catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const caught = invoke("chat_agent_ir_select", {
      query: "q",
      projectId: "p",
      expectedWorkspacePath: "/w",
      currentSceneId: "s",
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.invoke).toHaveBeenCalledWith(
      "chat_agent_ir_select",
      expect.anything(),
    );
    // Not the ordinary 10 s: still running at 11 s.
    let settled = false;
    void caught.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(caught).resolves.toMatchObject({
      name: "IpcInvokeError",
      code: "IPC_TIMEOUT",
      command: "chat_agent_ir_select",
      details: { timeoutMs: 20_000 },
    });
  });

  it("settles a withdrawn queued Mastra start locally before dispatch and lets audit export drain", async () => {
    const releaseSlots: Array<() => void> = [];
    const bridge = installBridge({
      invoke: vi.fn(
        () =>
          new Promise((resolve) => {
            releaseSlots.push(() => resolve({ ok: true, value: null }));
          }),
      ),
    });
    const { invoke } = await import("./tauri");
    const {
      acquireAuditExportActualTaskFailureTracking,
      awaitPendingIpcActualTasksForAuditExport,
    } = await import("./ipcQueue");
    const releaseTracking = acquireAuditExportActualTaskFailureTracking();
    try {
      const busy = Array.from({ length: 4 }, () => invoke("busy_mutation"));
      await vi.waitFor(() => expect(bridge.invoke).toHaveBeenCalledTimes(4));
      const controller = new AbortController();
      const cancelled = Symbol();
      const start = invoke(
        "mastra_agent_turn_start",
        { turnId: "waiting" },
        {
          allow: () => !controller.signal.aborted,
          cancelledValue: cancelled,
        },
      );
      controller.abort();
      for (const release of releaseSlots) release();
      await Promise.all(busy);
      await expect(start).resolves.toBe(cancelled);
      await expect(
        awaitPendingIpcActualTasksForAuditExport(),
      ).resolves.toBeUndefined();
      expect(bridge.invoke).toHaveBeenCalledTimes(4);
    } finally {
      releaseTracking();
    }
  });

  it("4 会話の返事を待つ間も原稿を保存・読込でき、静止確認は全件の完了を待つ", async () => {
    vi.useFakeTimers();
    const replies: Array<() => void> = [];
    const bridge = installBridge({
      invoke: vi.fn().mockImplementation((cmd: string) => {
        if (cmd !== "mastra_agent_turn_start")
          return Promise.resolve({ ok: true, value: cmd });
        return new Promise((resolve) => {
          replies.push(() => resolve({ ok: true, value: null }));
        });
      }),
    });
    const { invoke } = await import("./tauri");
    const {
      awaitPendingIpcActualTasks,
      awaitPendingIpcActualTasksForAuditExport,
    } = await import("./ipcQueue");
    const starts = Array.from({ length: 4 }, (_, i) =>
      invoke("mastra_agent_turn_start", { turnId: `t-${i}` }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toHaveLength(4);
    const save = invoke("save_scene_body_bundle", {
      payload: { sceneId: "s" },
    });
    const read = invoke("db_execute", {
      sql: "SELECT content FROM tree_nodes WHERE id = ?",
      params: ["s"],
      method: "get",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.invoke).toHaveBeenCalledTimes(6);
    await expect(Promise.all([save, read])).resolves.toEqual([
      "save_scene_body_bundle",
      "db_execute",
    ]);
    const drained = vi.fn();
    const drains = [
      awaitPendingIpcActualTasks(),
      awaitPendingIpcActualTasksForAuditExport(),
    ].map((task) => task.then(drained));
    replies.slice(1).forEach((reply) => reply());
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).not.toHaveBeenCalled();
    replies[0]!();
    await Promise.all([...starts, ...drains]);
    expect(drained).toHaveBeenCalledTimes(2);
  });

  it("Mastra answer と cancel は全 queue slot が埋まっていても通り、drain の mutation として残る", async () => {
    vi.useFakeTimers();
    const pendingStarts: Array<(value: unknown) => void> = [];
    const bridge = installBridge({
      invoke: vi.fn().mockImplementation((command: string) => {
        if (command === "mastra_agent_turn_answer") {
          return Promise.resolve({
            ok: true,
            value: { status: "accepted", requestId: "req-1" },
          });
        }
        if (command === "mastra_agent_turn_cancel") {
          return Promise.resolve({
            ok: true,
            value: { status: "ok", turnId: "t", found: true },
          });
        }
        return new Promise((resolve) => pendingStarts.push(resolve));
      }),
    });
    const { invoke, invokeMastraAgentTurnControl } = await import("./tauri");
    const starts = Array.from({ length: 4 }, () => invoke("busy_mutation"));
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.invoke).toHaveBeenCalledTimes(4);
    await expect(
      invokeMastraAgentTurnControl("mastra_agent_turn_answer", {
        requestId: "req-1",
        refusal: "authority-revoked",
      }),
    ).resolves.toEqual({ status: "accepted", requestId: "req-1" });
    await expect(
      invokeMastraAgentTurnControl("mastra_agent_turn_cancel", {
        turnId: "t",
      }),
    ).resolves.toEqual({ status: "ok", turnId: "t", found: true });
    expect(bridge.invoke).toHaveBeenCalledTimes(6);

    let drained = false;
    const { flushQuiescenceProviderStage } =
      await import("./quiescenceProviders");
    const drain = flushQuiescenceProviderStage("ipc-actual-tasks").then(() => {
      drained = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toBe(false);

    pendingStarts.forEach((resolve, index) =>
      resolve({
        ok: true,
        value: { status: "completed", turnId: `t-${index}` },
      }),
    );
    await Promise.all(starts);
    await expect(drain).resolves.toBeUndefined();
    expect(drained).toBe(true);
  });

  it("AgentRun notify bypasses full queue slots and releases the mutation drain at 10 seconds", async () => {
    vi.useFakeTimers();
    vi.doMock("@/application/chat/agentRunNotifyAvailability", () => ({
      AGENT_RUN_NOTIFY_ENABLED: true,
    }));
    const { AGENT_RUN_NOTIFY_COMMAND } =
      await import("@/../electron/shared/agentRunLifecycleWire");
    const { invoke } = await import("./tauri");
    const { notifyAgentRun } = await import("./agentRunNotifyApi");
    const { flushQuiescenceProviderStage } =
      await import("./quiescenceProviders");
    let finishBusy!: () => void;
    const busyReply = new Promise((resolve) => {
      finishBusy = () => resolve({ ok: true, value: null });
    });
    let finishNotify!: () => void;
    const notifyReply = new Promise((resolve) => {
      finishNotify = () => resolve({ ok: true, value: { status: "recorded" } });
    });
    const bridge = installBridge({
      invoke: vi.fn((cmd: string) =>
        cmd === AGENT_RUN_NOTIFY_COMMAND ? notifyReply : busyReply,
      ),
    });
    const busy = Array.from({ length: 4 }, () => invoke("busy_mutation"));
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.invoke).toHaveBeenCalledTimes(4);
    const debug = vi.spyOn(console, "debug");
    const settled = vi.fn();
    const request = {
      event: "closed",
      operationId: "op",
      projectId: "project",
      expectedWorkspacePath: "/workspace",
      word: "author_stop",
    } as const;
    const notify = notifyAgentRun(request).then(settled);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(bridge.invoke).toHaveBeenLastCalledWith(
        AGENT_RUN_NOTIFY_COMMAND,
        request,
      );
      expect(debug).not.toHaveBeenCalled();
      finishBusy();
      await Promise.all(busy);
      const drained = vi.fn();
      const drain = flushQuiescenceProviderStage("ipc-actual-tasks").then(
        drained,
        drained,
      );
      await vi.advanceTimersByTimeAsync(9_999);
      expect(drained).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith("error");
      expect(drained).toHaveBeenCalledExactlyOnceWith(undefined);
      await notify;
      await drain;
      finishNotify();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledExactlyOnceWith("error");
    } finally {
      finishBusy();
      finishNotify();
      await notify;
      debug.mockRestore();
      vi.doUnmock("@/application/chat/agentRunNotifyAvailability");
    }
  });

  it.each([
    "agent_run_close_after_preserve",
    "agent_run_resume",
    "agent_run_checkpoint",
  ])(
    "%s は通常の枠が埋まっていても送信し、期限まで drain に残る",
    async (command) => {
      vi.useFakeTimers();
      vi.doMock("@/application/chat/agentRunNotifyAvailability", () => ({
        AGENT_RUN_NOTIFY_ENABLED: true,
      }));
      const { invoke } = await import("./tauri");
      const { awaitPendingIpcActualTasks } = await import("./ipcQueue");
      const reply = { ok: true, value: { status: "not_recording" } };
      let release!: (value: typeof reply) => void;
      const pending = new Promise<typeof reply>((resolve) => {
        release = resolve;
      });
      let finishBusy!: (value: typeof reply) => void;
      const busyReply = new Promise<typeof reply>((resolve) => {
        finishBusy = resolve;
      });
      const bridge = installBridge({
        invoke: vi.fn((cmd: string) => (cmd === command ? pending : busyReply)),
      });
      const busy = Array.from({ length: 4 }, () => invoke("busy_mutation"));
      const settled = vi.fn();
      const sent = invoke(command).then(settled, settled);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(bridge.invoke).toHaveBeenCalledTimes(5);
        expect(bridge.invoke).toHaveBeenLastCalledWith(command, undefined);
        finishBusy(reply);
        await Promise.all(busy);
        const drained = vi.fn();
        const drain = awaitPendingIpcActualTasks().then(drained);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(drained).not.toHaveBeenCalled();
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(drained).toHaveBeenCalledOnce();
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({ code: "IPC_TIMEOUT" }),
        );
        await drain;
      } finally {
        finishBusy(reply);
        release(reply);
        await sent;
        vi.doUnmock("@/application/chat/agentRunNotifyAvailability");
      }
    },
  );

  const interruptibleReads = [
    "agent_run_interrupted_status",
    "agent_run_interrupted_content",
    "chronicle_temporal_inputs_read",
  ];
  it.each(interruptibleReads)(
    "%s の実通信が保留中でも mutation drain を終えられる",
    async (command) => {
      vi.useFakeTimers();
      vi.doMock("@/application/chat/agentRunNotifyAvailability", () => ({
        AGENT_RUN_NOTIFY_ENABLED: true,
      }));
      const { invoke } = await import("./tauri");
      const { awaitPendingIpcActualTasks } = await import("./ipcQueue");
      let release!: (value: unknown) => void;
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      const bridge = installBridge({ invoke: vi.fn(() => pending) });
      const called = vi.fn();
      const sent = invoke(command).then(called, called);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith(
          command,
          undefined,
        );
        const drained = vi.fn();
        const drain = awaitPendingIpcActualTasks().then(drained);
        await vi.advanceTimersByTimeAsync(0);
        expect(drained).toHaveBeenCalledOnce();
        expect(called).toHaveBeenCalledWith(
          expect.objectContaining({ code: "IPC_READ_CANCELLED" }),
        );
        await drain;
      } finally {
        release({ ok: true, value: { status: "not_recording" } });
        await sent;
        vi.doUnmock("@/application/chat/agentRunNotifyAvailability");
      }
    },
  );

  it.each(["mastra_agent_turn_answer", "mastra_agent_turn_cancel"] as const)(
    "%s keeps waiting for the bridge past the notification timeout",
    async (command) => {
      vi.useFakeTimers();
      let finish!: () => void;
      const reply = new Promise((resolve) => {
        finish = () => resolve({ ok: true, value: "reply" });
      });
      const bridge = installBridge({ invoke: vi.fn(() => reply) });
      const { invokeMastraAgentTurnControl } = await import("./tauri");
      const { flushQuiescenceProviderStage } =
        await import("./quiescenceProviders");
      const settled = vi.fn();
      const drained = vi.fn();
      const result = invokeMastraAgentTurnControl(command).then(
        settled,
        settled,
      );
      const drain = flushQuiescenceProviderStage("ipc-actual-tasks").then(
        drained,
        drained,
      );
      try {
        await vi.advanceTimersByTimeAsync(600_000);
        expect(bridge.invoke).toHaveBeenCalledOnce();
        expect(settled).not.toHaveBeenCalled();
        expect(drained).not.toHaveBeenCalled();
      } finally {
        finish();
        await Promise.all([result, drain]);
      }
      expect(settled).toHaveBeenCalledExactlyOnceWith("reply");
      expect(drained).toHaveBeenCalledExactlyOnceWith(undefined);
    },
  );

  it("AgentRun wrapper keeps IPC closed under the production flag", async () => {
    const bridge = installBridge();
    const { notifyAgentRun } = await import("./agentRunNotifyApi");
    await expect(
      notifyAgentRun({
        event: "closed",
        operationId: "op",
        projectId: "project",
        expectedWorkspacePath: "/workspace",
        word: "author_stop",
      }),
    ).resolves.toBe("not_recording");
    expect(bridge.invoke).not.toHaveBeenCalled();
  });

  it("drain 開始後に来た Mastra answer も実際の応答完了まで待つ", async () => {
    vi.useFakeTimers();
    let resolveStart!: (value: { ok: true; value: unknown }) => void;
    let resolveAnswer!: (value: { ok: true; value: unknown }) => void;
    const bridge = installBridge({
      invoke: vi.fn((command: string) => {
        if (command === "mastra_agent_turn_start") {
          return new Promise((resolve) => {
            resolveStart = resolve;
          });
        }
        if (command === "mastra_agent_turn_answer") {
          return new Promise((resolve) => {
            resolveAnswer = resolve;
          });
        }
        return Promise.resolve({ ok: true, value: null });
      }),
    });
    const { invoke, invokeMastraAgentTurnControl } = await import("./tauri");
    const start = invoke("mastra_agent_turn_start", { turnId: "t-1" });
    await vi.advanceTimersByTimeAsync(0);

    let drained = false;
    const { flushQuiescenceProviderStage } =
      await import("./quiescenceProviders");
    const drain = flushQuiescenceProviderStage("ipc-actual-tasks").then(() => {
      drained = true;
    });
    const answer = invokeMastraAgentTurnControl("mastra_agent_turn_answer", {
      requestId: "req-1",
      refusal: "authority-revoked",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.invoke).toHaveBeenCalledWith(
      "mastra_agent_turn_answer",
      expect.anything(),
    );
    expect(drained).toBe(false);

    resolveStart({ ok: true, value: { status: "completed", turnId: "t-1" } });
    await start;
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toBe(false);
    resolveAnswer({
      ok: true,
      value: { status: "accepted", requestId: "req-1" },
    });
    await expect(answer).resolves.toEqual({
      status: "accepted",
      requestId: "req-1",
    });
    await expect(drain).resolves.toBeUndefined();
    expect(drained).toBe(true);
  });

  it.each([
    "foreshadow_get",
    "foreshadow_load_anchors_for_scene",
    "list_annotations_for_scene",
    // モデル能力の registry の写し（PR-C2）：読み取り専用の 1 本も同じ 10 秒枠。
    "get_model_capability_snapshot",
  ])("%s は Editor sidecar read lane の10s枠を使う", async (command) => {
    vi.useFakeTimers();
    installBridge({
      invoke: vi.fn().mockReturnValue(new Promise(() => {})),
    });
    const { invoke } = await import("./tauri");
    const caught = invoke(command).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(11_000);
    await expect(caught).resolves.toMatchObject({
      name: "IpcInvokeError",
      code: "IPC_TIMEOUT",
      command,
      details: { timeoutMs: 10_000 },
    });
  });

  it("narrative_scene_body_declaration_state (CB-3) は read lane の10s枠を使い、declare/revoke は使わない", async () => {
    vi.useFakeTimers();
    installBridge({
      invoke: vi.fn().mockReturnValue(new Promise(() => {})),
    });
    const { invoke } = await import("./tauri");
    const caught = invoke("narrative_scene_body_declaration_state").catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(11_000);
    await expect(caught).resolves.toMatchObject({
      name: "IpcInvokeError",
      code: "IPC_TIMEOUT",
      command: "narrative_scene_body_declaration_state",
      details: { timeoutMs: 10_000 },
    });
    // The writers keep awaiting their real result (a timeout cannot cancel
    // native work, and the declare waits on Main's dialog).
    const declare = invoke("narrative_scene_body_declaration_declare").then(
      () => "settled",
      () => "settled",
    );
    await vi.advanceTimersByTimeAsync(11_000);
    const pending = Symbol("pending");
    await expect(
      Promise.race([declare, Promise.resolve(pending)]),
    ).resolves.toBe(pending);
  });

  it.each([
    ["SELECT * FROM projects", "all"],
    ["WITH current AS (SELECT 1 AS id) SELECT * FROM current", "all"],
    ["SELECT '/* UPDATE scenes */' AS harmless_marker", "get"],
  ])(
    "read-only db_execute (%s) は read lane の10s枠を使う",
    async (sql, method) => {
      vi.useFakeTimers();
      installBridge({
        invoke: vi.fn().mockReturnValue(new Promise(() => {})),
      });
      const { invoke } = await import("./tauri");
      const caught = invoke("db_execute", {
        sql,
        params: [],
        method,
      }).catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(11_000);
      await expect(caught).resolves.toMatchObject({
        name: "IpcInvokeError",
        code: "IPC_TIMEOUT",
        command: "db_execute",
        details: { timeoutMs: 10_000 },
      });
    },
  );

  it("lifecycle quiescence cancels an active read caller with a retryable typed error", async () => {
    let resolveBridge!: (value: { ok: true; value: null }) => void;
    installBridge({
      invoke: vi.fn().mockReturnValue(
        new Promise<{ ok: true; value: null }>((resolve) => {
          resolveBridge = resolve;
        }),
      ),
    });
    const [
      { invoke, isIpcLifecycleCancellation },
      { flushQuiescenceProviderStage },
    ] = await Promise.all([import("./tauri"), import("./quiescenceProviders")]);
    const read = invoke("db_execute", {
      sql: "SELECT * FROM projects",
      params: [],
      method: "all",
    });

    await Promise.resolve();
    await flushQuiescenceProviderStage("ipc-actual-tasks");
    const cancellation = await read.catch((error: unknown) => error);
    expect(cancellation).toMatchObject({
      name: "IpcInvokeError",
      code: "IPC_READ_CANCELLED",
      retryable: true,
      outcome: "failed",
    });
    expect(isIpcLifecycleCancellation(cancellation)).toBe(true);
    const wrappedCancellation = new Error("query adapter failed");
    Object.defineProperty(wrappedCancellation, "cause", {
      value: cancellation,
    });
    expect(isIpcLifecycleCancellation(wrappedCancellation)).toBe(true);
    const queryAdapterCancellation = new Error("query adapter failed");
    Object.defineProperty(queryAdapterCancellation, "cause", {
      value: {
        name: "IpcInvokeError",
        code: "IPC_READ_CANCELLED",
        retryable: true,
        outcome: "failed",
      },
    });
    expect(isIpcLifecycleCancellation(queryAdapterCancellation)).toBe(true);
    expect(isIpcLifecycleCancellation(new Error("ordinary failure"))).toBe(
      false,
    );

    resolveBridge({ ok: true, value: null });
    await Promise.resolve();
  });

  it("a failed update check in flight does not veto document quiescence", async () => {
    let rejectBridge!: (error: Error) => void;
    installBridge({
      invoke: vi.fn().mockReturnValue(
        new Promise((_resolve, reject) => {
          rejectBridge = reject;
        }),
      ),
    });
    const [{ invoke }, { flushQuiescenceProviderStage }] = await Promise.all([
      import("./tauri"),
      import("./quiescenceProviders"),
    ]);
    const checkOutcome = invoke("updater_check").catch(
      (error: unknown) => error,
    );
    await Promise.resolve();

    const quiescence = flushQuiescenceProviderStage("ipc-actual-tasks");
    rejectBridge(
      new Error("Electron updater is unavailable in development builds"),
    );

    await expect(quiescence).resolves.toBeUndefined();
    await expect(checkOutcome).resolves.toMatchObject({
      name: "IpcInvokeError",
      code: "IPC_READ_CANCELLED",
    });
  });

  it.each(["updater_download", "updater_install"])(
    "%s failure still vetoes document quiescence",
    async (command) => {
      let rejectBridge!: (error: Error) => void;
      installBridge({
        invoke: vi.fn().mockReturnValue(
          new Promise((_resolve, reject) => {
            rejectBridge = reject;
          }),
        ),
      });
      const [{ invoke }, { flushQuiescenceProviderStage }] = await Promise.all([
        import("./tauri"),
        import("./quiescenceProviders"),
      ]);
      const updateOutcome = invoke(command).catch((error: unknown) => error);
      await Promise.resolve();

      const quiescence = flushQuiescenceProviderStage("ipc-actual-tasks");
      rejectBridge(new Error("update operation failed"));

      await expect(quiescence).rejects.toMatchObject({
        name: "QuiescenceProviderStageError",
      });
      await expect(updateOutcome).resolves.toMatchObject({
        name: "IpcInvokeError",
      });
    },
  );

  it.each([
    "fts_search",
    "nir1_evidence_qualify",
    "nir1_entity_relation_bulk_review_list",
    "nir1_entity_relation_revision_read",
    "nir1_entity_relation_approved_codex_filter",
    "nir1_entity_relation_revision_read_current",
    "nir1_entity_relation_revision_restore",
    "nir1_change_review_read",
    "codex_state_history_list",
    "narrative_structure_health_list",
    "foreshadow_get",
    "narrative_scene_body_declaration_state",
    "get_model_capability_snapshot",
    "narrative_author_order_list",
  ])(
    "%s は lifecycle quiescence を保持せず read caller を cancel する",
    async (command) => {
      let resolveBridge!: (value: { ok: true; value: null }) => void;
      installBridge({
        invoke: vi.fn().mockReturnValue(
          new Promise<{ ok: true; value: null }>((resolve) => {
            resolveBridge = resolve;
          }),
        ),
      });
      const [{ invoke }, { flushQuiescenceProviderStage }] = await Promise.all([
        import("./tauri"),
        import("./quiescenceProviders"),
      ]);
      const readResult = invoke(command).catch((error: unknown) => error);

      await Promise.resolve();
      await expect(
        flushQuiescenceProviderStage("ipc-actual-tasks"),
      ).resolves.toBeUndefined();
      await expect(readResult).resolves.toMatchObject({
        name: "IpcInvokeError",
        code: "IPC_READ_CANCELLED",
        command,
        retryable: true,
        outcome: "failed",
      });

      resolveBridge({ ok: true, value: null });
      await Promise.resolve();
    },
  );

  it("semantic derived index は実処理を継続しても strict quiescence を保持しない", async () => {
    let resolveBridge!: (value: { ok: true; value: number }) => void;
    installBridge({
      invoke: vi.fn().mockReturnValue(
        new Promise<{ ok: true; value: number }>((resolve) => {
          resolveBridge = resolve;
        }),
      ),
    });
    const [{ invoke }, { flushQuiescenceProviderStage }] = await Promise.all([
      import("./tauri"),
      import("./quiescenceProviders"),
    ]);
    const derived = invoke<number>("semantic_reindex_all", {
      projectId: "project-1",
    });

    await Promise.resolve();
    await expect(
      flushQuiescenceProviderStage("ipc-actual-tasks"),
    ).resolves.toBeUndefined();

    resolveBridge({ ok: true, value: 42 });
    await expect(derived).resolves.toBe(42);
  });

  it.each([
    "semantic_reindex_all",
    "related_scenes_continue",
    "related_scenes_graph_continue",
  ])(
    "%s は lifecycle quiescence を保持せず derived caller を cancel する",
    async (command) => {
      let resolveBridge!: (value: { ok: true; value: number }) => void;
      installBridge({
        invoke: vi.fn().mockReturnValue(
          new Promise<{ ok: true; value: number }>((resolve) => {
            resolveBridge = resolve;
          }),
        ),
      });
      const [
        { invoke },
        { cancelDerivedIpcCallersForLifecycle },
        { flushQuiescenceProviderStage },
      ] = await Promise.all([
        import("./tauri"),
        import("./ipcQueue"),
        import("./quiescenceProviders"),
      ]);
      const derived = invoke<number>(command, { projectId: "project-1" });
      await Promise.resolve();

      await expect(
        flushQuiescenceProviderStage("ipc-actual-tasks"),
      ).resolves.toBeUndefined();
      cancelDerivedIpcCallersForLifecycle();
      await expect(derived).rejects.toMatchObject({
        name: "IpcInvokeError",
        code: "IPC_DERIVED_CANCELLED",
        command,
        retryable: true,
        outcome: "failed",
      });

      resolveBridge({ ok: true, value: 0 });
      await Promise.resolve();
    },
  );

  it("related_scenes_graph_continue の settle 形は release と同じ mutation lane を通る（DR-CP3A-45）", async () => {
    let resolveSettle!: (value: { ok: true; value: unknown }) => void;
    installBridge({
      invoke: vi.fn().mockReturnValue(
        new Promise<{ ok: true; value: unknown }>((resolve) => {
          resolveSettle = resolve;
        }),
      ),
    });
    const [
      { invoke },
      {
        acquireIpcDerivedAdmissionBarrier,
        acquireIpcMutationAdmissionBarrier,
        cancelDerivedIpcCallersForLifecycle,
      },
      { flushQuiescenceProviderStage },
    ] = await Promise.all([
      import("./tauri"),
      import("./ipcQueue"),
      import("./quiescenceProviders"),
    ]);
    const settleArgs = { operationTicket: "ticket-1", settle: "unused" };

    // A lifecycle that closes derived admission does not drop the declaration;
    // like release, it holds quiescence until Native has taken it.
    const releaseDerived = acquireIpcDerivedAdmissionBarrier();
    const settle = invoke("related_scenes_graph_continue", settleArgs);
    await Promise.resolve();
    cancelDerivedIpcCallersForLifecycle();
    let flushSettled = false;
    const flush = flushQuiescenceProviderStage("ipc-actual-tasks").then(() => {
      flushSettled = true;
    });
    await Promise.resolve();
    expect(flushSettled).toBe(false);
    resolveSettle({ ok: true, value: { status: "settled" } });
    await expect(settle).resolves.toEqual({ status: "settled" });
    await flush;
    releaseDerived();

    // A frozen audit export refuses it with the other mutations (and release).
    const releaseMutation = acquireIpcMutationAdmissionBarrier();
    await expect(
      invoke("related_scenes_graph_continue", settleArgs),
    ).rejects.toMatchObject({ code: "IPC_MUTATION_CANCELLED" });
    // The await form is still derived: the derived barrier, not this one.
    await expect(
      invoke("related_scenes_graph_continue", {
        operationTicket: "ticket-1",
        rawSceneIds: [],
      }),
    ).resolves.toEqual({ status: "settled" });
    releaseMutation();
  });

  it("cancel 後に完了した related_scenes_begin の ticket を一度だけ release する", async () => {
    let resolveBegin!: (value: {
      ok: true;
      value: {
        status: "raw-ready";
        denseHits: [];
        snapshot: {
          queryBinding: string;
          originalSnapshotUsable: true;
          supportedProfile: true;
        };
        ir: { status: "pending"; operationTicket: string };
      };
    }) => void;
    const beginResult = new Promise<Parameters<typeof resolveBegin>[0]>(
      (resolve) => {
        resolveBegin = resolve;
      },
    );
    const bridge = installBridge({
      invoke: vi.fn((command: string) => {
        if (command === "related_scenes_begin") return beginResult;
        if (command === "related_scenes_release") {
          return Promise.resolve({
            ok: true as const,
            value: { status: "released" as const },
          });
        }
        throw new Error(`Unexpected command: ${command}`);
      }),
    });
    const [
      { invoke },
      { cancelDerivedIpcCallersForLifecycle },
      { flushQuiescenceProviderStage },
    ] = await Promise.all([
      import("./tauri"),
      import("./ipcQueue"),
      import("./quiescenceProviders"),
    ]);
    const callerResult = invoke("related_scenes_begin", {
      expectedWorkspacePath: "/workspace",
      projectId: "project-1",
      currentSceneId: "scene-1",
      query: "saved prose",
    }).catch((error: unknown) => error);
    await Promise.resolve();

    await expect(
      flushQuiescenceProviderStage("ipc-actual-tasks"),
    ).resolves.toBeUndefined();
    cancelDerivedIpcCallersForLifecycle();
    await expect(callerResult).resolves.toMatchObject({
      name: "IpcInvokeError",
      code: "IPC_DERIVED_CANCELLED",
      command: "related_scenes_begin",
      retryable: true,
      outcome: "failed",
    });

    resolveBegin({
      ok: true,
      value: {
        status: "raw-ready",
        denseHits: [],
        snapshot: {
          queryBinding: "query-1",
          originalSnapshotUsable: true,
          supportedProfile: true,
        },
        ir: { status: "pending", operationTicket: "ticket-late" },
      },
    });
    await vi.waitFor(() => expect(bridge.invoke).toHaveBeenCalledTimes(2));
    await expect(
      flushQuiescenceProviderStage("ipc-actual-tasks"),
    ).resolves.toBeUndefined();
    expect(bridge.invoke.mock.calls).toEqual([
      [
        "related_scenes_begin",
        {
          expectedWorkspacePath: "/workspace",
          projectId: "project-1",
          currentSceneId: "scene-1",
          query: "saved prose",
        },
      ],
      ["related_scenes_release", { operationTicket: "ticket-late" }],
    ]);
  });

  it("begin result と同じ turn に cancel しても late ticket を一度だけ release する", async () => {
    let resolveBegin!: (value: {
      ok: true;
      value: {
        ir: { status: "pending"; operationTicket: string };
      };
    }) => void;
    const beginResult = new Promise<Parameters<typeof resolveBegin>[0]>(
      (resolve) => {
        resolveBegin = resolve;
      },
    );
    const bridge = installBridge({
      invoke: vi.fn((command: string) =>
        command === "related_scenes_begin"
          ? beginResult
          : Promise.resolve({ ok: true, value: { status: "released" } }),
      ),
    });
    const [{ invoke }, { cancelDerivedIpcCallersForLifecycle }] =
      await Promise.all([import("./tauri"), import("./ipcQueue")]);
    const callerResult = invoke("related_scenes_begin").catch(
      (error: unknown) => error,
    );
    await Promise.resolve();

    resolveBegin({
      ok: true,
      value: { ir: { status: "pending", operationTicket: "ticket-race" } },
    });
    queueMicrotask(cancelDerivedIpcCallersForLifecycle);

    await expect(callerResult).resolves.toMatchObject({
      code: "IPC_DERIVED_CANCELLED",
    });
    await vi.waitFor(() => expect(bridge.invoke).toHaveBeenCalledTimes(2));
    expect(bridge.invoke.mock.calls[1]).toEqual([
      "related_scenes_release",
      { operationTicket: "ticket-race" },
    ]);
  });

  it.each([
    ["null response", null],
    ["array response", []],
    ["missing ir", { status: "raw-ready" }],
    ["non-pending ir", { ir: { status: "unavailable" } }],
    ["blank ticket", { ir: { status: "pending", operationTicket: "  " } }],
  ])("cancel 後の %s は release しない", async (_label, value) => {
    let resolveBegin!: (value: { ok: true; value: unknown }) => void;
    const beginResult = new Promise<Parameters<typeof resolveBegin>[0]>(
      (resolve) => {
        resolveBegin = resolve;
      },
    );
    const bridge = installBridge({
      invoke: vi.fn(() => beginResult),
    });
    const [{ invoke }, { cancelDerivedIpcCallersForLifecycle }] =
      await Promise.all([import("./tauri"), import("./ipcQueue")]);
    const callerResult = invoke("related_scenes_begin").catch(
      (error: unknown) => error,
    );
    await Promise.resolve();

    cancelDerivedIpcCallersForLifecycle();
    await expect(callerResult).resolves.toMatchObject({
      code: "IPC_DERIVED_CANCELLED",
    });
    resolveBegin({ ok: true, value });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bridge.invoke).toHaveBeenCalledOnce();
  });

  it("late ticket の release failure を処理済み rejection として記録する", async () => {
    let resolveBegin!: (value: {
      ok: true;
      value: { ir: { status: "pending"; operationTicket: string } };
    }) => void;
    const beginResult = new Promise<Parameters<typeof resolveBegin>[0]>(
      (resolve) => {
        resolveBegin = resolve;
      },
    );
    const bridge = installBridge({
      invoke: vi.fn((command: string) =>
        command === "related_scenes_begin"
          ? beginResult
          : Promise.resolve({ ok: false, error: "release failed" }),
      ),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const [{ invoke }, { cancelDerivedIpcCallersForLifecycle }] =
      await Promise.all([import("./tauri"), import("./ipcQueue")]);
    const callerResult = invoke("related_scenes_begin").catch(
      (error: unknown) => error,
    );
    await Promise.resolve();

    cancelDerivedIpcCallersForLifecycle();
    await expect(callerResult).resolves.toMatchObject({
      code: "IPC_DERIVED_CANCELLED",
    });
    resolveBegin({
      ok: true,
      value: { ir: { status: "pending", operationTicket: "ticket-fails" } },
    });

    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(bridge.invoke.mock.calls[1]).toEqual([
      "related_scenes_release",
      { operationTicket: "ticket-fails" },
    ]);
    warn.mockRestore();
  });

  it("related_scenes_release は実処理が完了するまで lifecycle quiescence を保持する", async () => {
    let resolveBridge!: (value: { ok: true; value: null }) => void;
    installBridge({
      invoke: vi.fn().mockReturnValue(
        new Promise<{ ok: true; value: null }>((resolve) => {
          resolveBridge = resolve;
        }),
      ),
    });
    const [{ invoke }, { flushQuiescenceProviderStage }] = await Promise.all([
      import("./tauri"),
      import("./quiescenceProviders"),
    ]);
    const release = invoke("related_scenes_release", {
      operationTicket: "ticket-1",
    });
    await Promise.resolve();

    let flushSettled = false;
    const flush = flushQuiescenceProviderStage("ipc-actual-tasks").then(() => {
      flushSettled = true;
    });
    await Promise.resolve();
    expect(flushSettled).toBe(false);

    resolveBridge({ ok: true, value: null });
    await expect(release).resolves.toBeNull();
    await expect(flush).resolves.toBeUndefined();
  });

  it.each([
    ["mastra_agent_turn_start", { turnId: "t-1" }, 10 * 60_000],
    ["open_workspace", { path: "/tmp/ws" }, 301_000],
    [
      "db_execute",
      { sql: "UPDATE scenes SET title = ?", params: ["x"], method: "run" },
      11_000,
    ],
    [
      "db_execute",
      {
        sql: "INSERT INTO scenes (id) VALUES (?) RETURNING id",
        params: ["scene-1"],
        method: "all",
      },
      11_000,
    ],
    [
      "db_execute",
      {
        sql: "WITH marker(v) AS (SELECT '/*') UPDATE scenes SET title = '*/' WHERE id = ? RETURNING id",
        params: ["scene-1"],
        method: "all",
      },
      11_000,
    ],
    ["events_index_entry", { eventId: "event-1" }, 301_000],
    ["activate_license", { key: "GRIM-KEY-1234" }, 301_000],
    ["unknown_mutating_command", undefined, 11_000],
  ] as const)(
    "%s は旧 caller timeout を超えても実処理の結果を待つ",
    async (command, args, elapsedMs) => {
      vi.useFakeTimers();
      let resolveBridge!: (envelope: { ok: true; value: string }) => void;
      const bridgeResult = new Promise<{ ok: true; value: string }>(
        (resolve) => {
          resolveBridge = resolve;
        },
      );
      installBridge({
        invoke: vi.fn().mockReturnValue(bridgeResult),
      });
      const { invoke } = await import("./tauri");

      let settled = false;
      const promise = invoke<string>(command, args);
      void promise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );

      await vi.advanceTimersByTimeAsync(elapsedMs);
      expect(settled).toBe(false);

      resolveBridge({ ok: true, value: "late success" });
      await expect(promise).resolves.toBe("late success");
    },
  );

  it.each([
    "semantic_search",
    "codex_semantic_search",
    "events_semantic_search",
    "chat_message_search",
  ])("%s は read-only semantic 検索用の300s枠を使う", async (command) => {
    vi.useFakeTimers();
    installBridge({
      invoke: vi.fn().mockReturnValue(new Promise(() => {})),
    });
    const { invoke } = await import("./tauri");

    let settled = false;
    const promise = invoke(command);
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(11_000);
    expect(settled).toBe(false);

    const expectation = expect(promise).rejects.toThrow(
      /IPC timeout after 300000ms/,
    );
    await vi.advanceTimersByTimeAsync(290_000);
    await expectation;
  });

  it("detect_cli_binary は read-only 探索用の300s枠を使う", async () => {
    vi.useFakeTimers();
    installBridge({
      invoke: vi.fn().mockReturnValue(new Promise(() => {})),
    });
    const { invoke } = await import("./tauri");

    let settled = false;
    const promise = invoke("detect_cli_binary", { cli: "claude" });
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await vi.advanceTimersByTimeAsync(11_000);
    expect(settled).toBe(false);
    const expectation = expect(promise).rejects.toThrow(
      /IPC timeout after 300000ms/,
    );
    await vi.advanceTimersByTimeAsync(290_000);
    await expectation;
  });
});

describe("local chat capture wrappers", () => {
  it("dispatches exact capture and cancellation commands with typed receipts", async () => {
    const submission = {
      submissionId: "submission-1",
      messageId: "message-1",
      chatSessionId: "session-1",
      sceneId: "scene-1",
      content: "exact local user input",
      createdAt: "2026-09-28T10:00:00.000Z",
    };
    const cancelSubmission = {
      submissionId: submission.submissionId,
      messageId: submission.messageId,
      chatSessionId: submission.chatSessionId,
      sceneId: submission.sceneId,
    };
    const bridge = installBridge({
      invoke: vi.fn(async (command: string) => ({
        ok: true,
        value:
          command === "capture_current_chat_input"
            ? {
                status: "accepted",
                projectId: "project-1",
                chatSessionId: submission.chatSessionId,
                sceneId: submission.sceneId,
                messageId: submission.messageId,
              }
            : command === "cancel_current_chat_input"
              ? {
                  status: "cancelled",
                  submissionId: submission.submissionId,
                  messageId: submission.messageId,
                }
              : { status: "retired", chatSessionId: submission.chatSessionId },
      })),
    });
    const {
      captureCurrentChatInput,
      cancelCurrentChatInput,
      retireCurrentChatInput,
    } = await import("./tauri");

    await expect(captureCurrentChatInput(submission)).resolves.toEqual({
      status: "accepted",
      projectId: "project-1",
      chatSessionId: submission.chatSessionId,
      sceneId: submission.sceneId,
      messageId: submission.messageId,
    });
    await expect(cancelCurrentChatInput(cancelSubmission)).resolves.toEqual({
      status: "cancelled",
      submissionId: submission.submissionId,
      messageId: submission.messageId,
    });
    await expect(
      retireCurrentChatInput(submission.chatSessionId),
    ).resolves.toEqual({
      status: "retired",
      chatSessionId: submission.chatSessionId,
    });
    expect(bridge.invoke).toHaveBeenNthCalledWith(
      1,
      "capture_current_chat_input",
      {
        submission,
      },
    );
    expect(bridge.invoke).toHaveBeenNthCalledWith(
      2,
      "cancel_current_chat_input",
      {
        submission: cancelSubmission,
      },
    );
    expect(bridge.invoke).toHaveBeenNthCalledWith(
      3,
      "retire_current_chat_input",
      { chatSessionId: submission.chatSessionId },
    );
  });
});

describe("listen / emit の electron 分岐", () => {
  it("listen は bridge.listen へ写像し、payload をそのまま handler に渡す", async () => {
    const unlistenSpy = vi.fn();
    const capturedCbs: Array<(payload: unknown) => void> = [];
    installBridge({
      listen: vi.fn((_ch: string, cb: (payload: unknown) => void) => {
        capturedCbs.push(cb);
        return unlistenSpy;
      }),
    });
    const { listen } = await import("./tauri");

    const received: unknown[] = [];
    const unlisten = await listen<{ chunk: string }>(
      "chat:stream-chunk",
      (p) => {
        received.push(p);
      },
    );

    expect(capturedCbs).toHaveLength(1);
    capturedCbs[0]({ chunk: "断章" });
    expect(received).toEqual([{ chunk: "断章" }]);

    unlisten();
    expect(unlistenSpy).toHaveBeenCalledOnce();
  });

  it("emit は bridge.emit へ写像する", async () => {
    const bridge = installBridge();
    const { emit } = await import("./tauri");
    await emit("codex:data-changed", { projectId: "p1" });
    expect(bridge.emit).toHaveBeenCalledWith("codex:data-changed", {
      projectId: "p1",
    });
  });

  it("Tauri 窓では listen/emit は bridge に触れない（分岐順）", async () => {
    (window as unknown as AnyWindow).__TAURI_INTERNALS__ = {};
    const bridge = installBridge();
    const tauriListen = vi.fn().mockResolvedValue(() => {});
    const tauriEmit = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@tauri-apps/api/event", () => ({
      listen: tauriListen,
      emit: tauriEmit,
    }));

    const { listen, emit } = await import("./tauri");
    await listen("chat:stream-chunk", () => {});
    await emit("codex:data-changed", {});
    expect(tauriListen).toHaveBeenCalledOnce();
    expect(tauriEmit).toHaveBeenCalledOnce();
    expect(bridge.listen).not.toHaveBeenCalled();
    expect(bridge.emit).not.toHaveBeenCalled();
  });
});

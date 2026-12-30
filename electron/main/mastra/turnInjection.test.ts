import { describe, expect, it, vi } from "vitest";
import type { AiAuditEventInput } from "../../shared/aiAuditEvents.js";
import { MASTRA_AGENT_TURN_MESSAGE_TEXT_UTF16_MAX } from "../../shared/mastraAgentTurnWire.js";
import { createMastraAgentTurnRoute } from "../mastraAgentTurnGate.js";
import { projectAiChatPolicyAllows } from "../mastraChatPolicy.js";
import { createMainAgentAuditSink } from "./agentAuditSink.js";
import { createTurnInjection, type InjectionState } from "./turnInjection.js";

const turnId = "00000000-0000-4000-8000-000000000001";
const first = { turnId, inputId: "input-1", text: "  一つ目  " };
const second = { ...first, inputId: "input-2", text: "二つ目" };
const refused = (reason: string) => ({ status: "refused", reason });

function setup(open?: boolean, routeOpen = true) {
  const sender = { id: 1, isDestroyed: () => false };
  const win = { id: 2, webContents: sender, isDestroyed: () => false };
  const callerIdentity = { senderId: sender.id };
  const owner = { sender, win, callerIdentity };
  const issued = new Set<unknown>([callerIdentity]);
  const profile = {
    restricted: false,
    activating: false,
    unavailable: false,
    isIssuedCallerIdentity: vi.fn((id: unknown) => issued.has(id)),
  };
  const route = createMastraAgentTurnRoute({
    open: routeOpen,
    profileEgress: profile,
  });
  const current = { state: "active" as InjectionState, background: false };
  const port = createTurnInjection({
    open,
    route,
    profile,
    owner,
    turnId,
    chatSessionId: "chat-1",
    state: () => current.state,
    isBackground: () => current.background,
  });
  return { port, owner, current, issued, profile };
}

describe("途中の発言の受け口", () => {
  it("既定では閉じ、通常の門が閉じている時も送り手を調べない", () => {
    for (const { port, owner, profile } of [setup(), setup(true, false)]) {
      expect(port.inject(owner, first)).toEqual(refused("gate-closed"));
      expect(profile.isIssuedCallerIdentity).not.toHaveBeenCalled();
      expect(port.takeForSend(1, [])).toBeUndefined();
    }
  });

  it.each(["busy", "waiting", "unsupported"] as const)(
    "%s の間は預からない",
    (state) => {
      const { port, owner, current } = setup(true);
      current.state = state;
      expect(port.inject(owner, first)).toEqual(refused(state));
      current.state = "active";
      expect(port.takeForSend(1, [])).toBeUndefined();
    },
  );

  it("終了時は残った控えだけが未送信。遅着や二度目の終了では渡さない", () => {
    const { port, owner } = setup(true);
    expect(port.inject(owner, first)).toEqual({ status: "ok" });
    expect(port.finish()).toEqual(first);
    expect(port.finish()).toBeUndefined();
    expect(port.inject(owner, second)).toEqual(refused("turn-finished"));
    expect(port.takeForSend(1, [])).toBeUndefined();
  });

  it("別の回と不正な値、文脈や権限の持ち込みを拒み、控えは呼出元の変更から守る", () => {
    const { port, owner } = setup(true);
    for (const extra of [
      { turnId: "00000000-0000-4000-8000-000000000002" },
      { inputId: " " },
      { inputId: "x".repeat(129) },
      { text: "\n " },
      { text: "x".repeat(MASTRA_AGENT_TURN_MESSAGE_TEXT_UTF16_MAX + 1) },
      { callerIdentity: owner.callerIdentity },
      { codex: [] },
      { role: "system" },
    ])
      expect(port.inject(owner, { ...first, ...extra })).toEqual(
        refused("invalid"),
      );
    const copy = { ...first };
    expect(port.inject(owner, copy)).toEqual({ status: "ok" });
    copy.text = "変更後";
    expect(port.finish()).toEqual(first);
  });

  it("待ちは一つ。満杯の分は預からず、同じ送信を再び通っても次の分は渡さない", () => {
    const { port, owner } = setup(true);
    expect(port.inject(owner, first)).toEqual({ status: "ok" });
    expect(port.inject(owner, second)).toEqual(refused("already-pending"));
    expect(port.takeForSend(1, [])?.message).toEqual({
      role: "user",
      content: first.text,
    });
    expect(port.inject(owner, second)).toEqual({ status: "ok" });
    expect(port.inject(owner, first)).toEqual(refused("invalid"));
    expect(port.takeForSend(1, [])).toBeUndefined();
    expect(port.takeForSend(2, [])?.message.content).toBe(second.text);
    expect(port.inject(owner, { ...first, text: "別の本文" })).toEqual(
      refused("invalid"),
    );
    expect(port.takeForSend(3, [])).toBeUndefined();
    expect(port.finish()).toBeUndefined();
  });

  it("空だった送信の後に届いた分は、次の送信まで渡さない", () => {
    const { port, owner } = setup(true);
    expect(port.takeForSend(1, [])).toBeUndefined();
    port.inject(owner, first);
    expect(port.takeForSend(1, [])).toBeUndefined();
    expect(port.takeForSend(2, [])?.injected.inputId).toBe(first.inputId);
  });

  it.each(["restricted", "activating", "unavailable"] as const)(
    "%s は受付時と引渡し時に拒む",
    (key) => {
      const { port, owner, profile } = setup(true);
      profile[key] = true;
      expect(port.inject(owner, first)).toEqual(refused("restricted"));
      profile[key] = false;
      expect(port.inject(owner, first)).toEqual({ status: "ok" });
      profile[key] = true;
      expect(port.takeForSend(1, [])).toBeUndefined();
      expect(port.finish()).toEqual(first);
    },
  );

  it("通常の送り手検査に加え、別の正規の窓も拒み、引渡し前の失効も検出する", () => {
    const { port, owner, issued } = setup(true);
    const sender = { ...owner.sender, id: 3 };
    const callerIdentity = { senderId: sender.id };
    issued.add(callerIdentity);
    for (const context of [
      { ...owner, callerIdentity: { ...owner.callerIdentity } },
      { ...owner, win: { ...owner.win, webContents: sender } },
      {
        sender,
        callerIdentity,
        win: { ...owner.win, id: 4, webContents: sender },
      },
    ])
      expect(port.inject(context, first)).toEqual(refused("sender-refused"));
    expect(port.inject(owner, first)).toEqual({ status: "ok" });
    issued.clear();
    expect(port.takeForSend(1, [])).toBeUndefined();
  });

  it("送信時の Phase 解決済み Codex を通常の文脈と同じ規則で絞る", () => {
    const { port, owner } = setup(true);
    port.inject(owner, first);
    const visible = {
      contextMode: "mentioned",
      reason: "current-mention" as const,
      text: "公開",
    };
    expect(
      port.takeForSend(1, [
        visible,
        {
          ...visible,
          contextMode: "hidden",
          reason: "explicit-pin",
          text: "秘匿",
        },
        { ...visible, contextMode: "unknown", text: "不明" },
        { ...visible, reason: "relation", text: "関係だけ" },
      ])?.codex,
    ).toEqual([visible]);
  });

  it.each(["run_app_command", "apply_layout_preset"])(
    "%s は表で許し、裏で拒み、表に戻ると再び許す",
    (name) => {
      const { port, current } = setup(true);
      const names = [name, "get_ui_state"];
      expect(names.filter(port.toolAllowed)).toEqual(names);
      current.background = true;
      expect(names.filter(port.toolAllowed)).toEqual(["get_ui_state"]);
      expect(port.toolAllowed(name)).toBe(false);
      current.background = false;
      expect(port.toolAllowed(name)).toBe(true);
    },
  );
});

describe("引渡し後の送信境界", () => {
  it("取り出し後の方針確認に失敗しても終了後に未送信の本文を回収できる", () => {
    const { port, owner } = setup(true);
    port.inject(owner, first);
    const taken = port.takeForSend(1, [])!;
    expect(projectAiChatPolicyAllows(JSON.stringify({ rows: [] }))).toBe(false);
    expect(port.finish()).toBeUndefined();
    expect(taken.takeUnsent()).toEqual(first);
    expect(taken.takeUnsent()).toBeUndefined();
  });

  it("渡し済みの番号は同じ本文でも別の本文でも拒み、待ちに入れない", () => {
    const { port, owner } = setup(true);
    port.inject(owner, first);
    const taken = port.takeForSend(1, [])!;
    taken.markDispatched();
    for (const text of [first.text, "別の本文"]) {
      expect(port.inject(owner, { ...first, text })).toEqual(
        refused("invalid"),
      );
    }
    expect(port.takeForSend(2, [])).toBeUndefined();
    expect(port.finish()).toBeUndefined();
    expect(taken.takeUnsent()).toBeUndefined();
  });

  it.each([
    "送信準備失敗",
    "監査失敗",
    "送信失敗",
    "保存失敗",
    "停止",
    "結末不明",
  ])(
    "%s：監査には取り出した inputId だけを記録し、引渡し前の失敗だけ本文を返す",
    async (failure) => {
      const { port, owner } = setup(true);
      const batches: AiAuditEventInput[][] = [];
      const sink = createMainAgentAuditSink({
        backend: {
          async aiAuditAppendBatch(_workspace, _project, events) {
            const batch = events as AiAuditEventInput[];
            if (
              failure === "送信準備失敗" &&
              batch.some((row) => row.eventType === "request.prepared")
            ) {
              throw new Error("prepare failed");
            }
            if (
              failure === "監査失敗" &&
              batch[0].eventType === "request.dispatched"
            ) {
              throw new Error("append failed");
            }
            if (
              failure === "保存失敗" &&
              batch[0].eventType === "response.completed"
            ) {
              throw new Error("save failed");
            }
            batches.push(batch);
            return JSON.stringify({ insertedCount: batch.length });
          },
        },
        appVersion: "1.0.0",
        expectedWorkspacePath: "/ws",
        projectId: "project",
        operationId: turnId,
      });
      port.inject(owner, first);
      const taken = port.takeForSend(1, [])!;
      expect(batches).toEqual([]);
      expect(taken.injected.inputId).toBe(first.inputId);
      const begin = sink.begin({
        messages: [taken.message],
        tools: [],
        thinking: null,
        effort: null,
        reasoningEnabled: null,
        reasoningEffort: null,
        systemCacheSegments: null,
        apiVariant: null,
        webSearch: null,
        systemVolatileTail: null,
        model: "model",
        provider: "anthropic",
        endpointId: null,
        expectedOllamaEndpoint: null,
      });
      if (failure === "送信準備失敗") {
        expect(port.inject(owner, second)).toEqual({ status: "ok" });
        await expect(begin).rejects.toThrow("prepare failed");
        expect(batches).toEqual([]);
        expect(taken.takeUnsent()).toEqual(first);
        expect(taken.takeUnsent()).toBeUndefined();
        expect(port.finish()).toEqual(second);
        return;
      }
      const handle = await begin;
      const injected = () =>
        batches
          .flat()
          .filter((row) => row.eventType === "request.input.injected");
      expect(injected()).toHaveLength(0);
      const dispatch = sink.dispatched(handle, taken.injected);
      if (failure === "監査失敗") {
        await expect(dispatch).rejects.toThrow("append failed");
        expect(injected()).toHaveLength(0);
        expect(taken.takeUnsent()).toEqual(first);
      } else {
        await dispatch;
        expect(batches.at(-1)?.map((row) => row.eventType)).toEqual([
          "request.dispatched",
          "request.input.injected",
        ]);
        expect(injected()[0].payload).toMatchObject({
          conversationId: "chat-1",
          turnId,
          inputId: taken.injected.inputId,
          midTurn: true,
        });
        taken.markDispatched();
        if (failure === "停止")
          await sink.cancel(handle, { reason: "user-stop" });
        if (failure === "結末不明")
          await sink.ambiguous(handle, { cause: "sender-gone" });
        if (failure === "送信失敗")
          await sink.fail(handle, new Error("send failed"));
        if (failure === "保存失敗") {
          await expect(
            sink.complete(handle, {
              response: {
                blocks: [],
                stopReason: "end_turn",
                inputTokens: 1,
                outputTokens: 0,
              },
              usage: {
                inputTokens: 1,
                outputTokens: 0,
                cacheReadTokens: null,
                cacheWriteTokens: null,
                cost: null,
                stopReason: "end_turn",
              },
            }),
          ).rejects.toThrow("save failed");
        }
        expect(injected()).toHaveLength(1);
      }
      expect(taken.takeUnsent()).toBeUndefined();
      expect(port.takeForSend(2, [])).toBeUndefined();
      expect(port.inject(owner, first)).toEqual(refused("invalid"));
      expect(port.finish()).toBeUndefined();
    },
  );
});

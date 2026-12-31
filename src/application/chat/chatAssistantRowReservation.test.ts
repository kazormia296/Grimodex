import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadToolCatalog } from "@/features/chat/agent/toolCatalog";

// 道具の一覧は送信の前に読み込まれる。この試験は読み込み後の状態で、送信と同じ道具を使う。
beforeAll(async () => {
  await loadToolCatalog();
});

const gates = vi.hoisted(() => ({ licenseRestricted: false, quiescent: true }));
vi.mock("@/features/license/gate", () => ({
  isWriteRestrictedByLicense: () => gates.licenseRestricted,
}));
vi.mock("@/application/lifecycle/quiescenceLease", () => ({
  canScheduleQuiescenceMutation: () => gates.quiescent,
}));
vi.mock("@/features/ai-policy/policyGuard", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/ai-policy/policyGuard")
  >()),
  cachedAiPolicyWriteFailure: () => null,
}));
import {
  createAssistantRowReservation,
  sendableHistory,
} from "./chatAssistantRowReservation";
import { CLI_INPUT_RETURNED } from "./chatMessageMetadata";
import { createGuardedExecuteTool } from "./chatAgentToolHandlers";
import { cliFailureCases } from "@/features/chat/cliFailure.testSupport";
// 失敗の文の訳は、本番では初期の chatStoreSupport が登録する。試験でも先に登録する。
import "@/features/chat/cliFailureTranslations";

type M = {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  metadata?: string | null;
};
const m = (
  id: string,
  role: M["role"],
  content: string,
  metadata?: Record<string, unknown>,
): M => ({
  id,
  role,
  content,
  ...(metadata ? { metadata: JSON.stringify(metadata) } : {}),
});

describe("sendableHistory", () => {
  it("keeps normal user/assistant pairs and system rows", () => {
    const messages = [
      m("s", "system", "sys"),
      m("u1", "user", "q1"),
      m("a1", "assistant", "r1"),
      m("u2", "user", "q2"),
      m("a2", "assistant", "r2"),
    ];
    expect(sendableHistory(messages)).toEqual(messages);
  });

  it("入力欄に返した印のある user 行だけを除き、同文の印なしの行を残す", () => {
    const returned = m("returned", "user", "最初", {
      runtime_error: CLI_INPUT_RETURNED,
    });
    const sent = m("sent", "user", "最初");
    expect(sendableHistory([returned, sent])).toEqual([sent]);
  });

  it("drops an empty assistant row left by a stopped or failed turn", () => {
    expect(
      sendableHistory([
        m("u1", "user", "q1"),
        m("a1", "assistant", "r1"),
        m("a2", "assistant", ""),
        m("a3", "assistant", "", { stopped: true }),
        m("u2", "user", "q2"),
      ]).map((x) => x.id),
    ).toEqual(["u1", "a1", "u2"]);
  });

  it("drops a failed or stopped assistant row whose user row was never saved", () => {
    expect(
      sendableHistory([
        m("u1", "user", "q1"),
        m("a1", "assistant", "r1"),
        m("failed", "assistant", "partial", { runtime_error: "down" }),
        m("stopped", "assistant", "partial", { stopped: true }),
        m("u2", "user", "q2"),
        m("a2", "assistant", "r2"),
      ]).map((x) => x.id),
    ).toEqual(["u1", "a1", "u2", "a2"]);
    expect(
      sendableHistory([m("x", "assistant", "partial", { runtime_error: "e" })]),
    ).toEqual([]);
  });

  it("keeps an unmarked assistant row regardless of its position", () => {
    const messages = [
      m("a0", "assistant", "greeting"),
      m("u1", "user", "q1"),
      m("a1", "assistant", "r1"),
      m("a1b", "assistant", "continued"),
      m("u2", "user", "q2"),
      m("ok", "assistant", "r", { runtime_error: "late" }),
    ];
    expect(sendableHistory(messages).map((x) => x.id)).toEqual([
      "a0",
      "u1",
      "a1",
      "a1b",
      "u2",
      "ok",
    ]);
  });

  it("keeps a summary marker without counting it for alternation", () => {
    expect(
      sendableHistory([
        m("u1", "user", "q1"),
        m("a1", "assistant", "r1"),
        m("summary-1", "assistant", "要約", { summary_id: "1" }),
        m("u2", "user", "q2"),
        m("a2", "assistant", "r2"),
        m("summary-2", "assistant", "要約2", { summary_id: "2" }),
        m("failed", "assistant", "partial", { runtime_error: "down" }),
      ]).map((x) => x.id),
    ).toEqual(["u1", "a1", "summary-1", "u2", "a2", "summary-2"]);
  });
});

describe("createAssistantRowReservation", () => {
  beforeEach(() => {
    gates.licenseRestricted = false;
    gates.quiescent = true;
  });
  const setup = (opts: {
    addMessage: ReturnType<typeof vi.fn>;
    listMessages?: ReturnType<typeof vi.fn>;
    guards?: (() => boolean)[];
    content?: string;
    metadata?: string;
    resume?: Parameters<typeof createAssistantRowReservation>[0]["resume"];
    assertCurrent?: () => void;
    onAbandoned?: () => Promise<void>;
  }) => {
    const warn = vi.fn();
    const reservation = createAssistantRowReservation({
      chatApi: {
        addMessage: opts.addMessage as never,
        listMessages: (opts.listMessages ??
          vi.fn(() => Promise.resolve([]))) as never,
      },
      getSessionId: () => "s1",
      message: { id: "a1", createdAt: "2026-11-18T00:00:00.000Z" },
      getMessages: () =>
        opts.content === undefined
          ? []
          : [{ id: "a1", content: opts.content, metadata: opts.metadata }],
      resume: opts.resume,
      assertCurrent: opts.assertCurrent ?? (() => {}),
      writeGuards: opts.guards ?? [() => true],
      onAbandoned: opts.onAbandoned,
      debugLog: { warn },
      errorDetail: (error) => String(error),
    });
    return { reservation, warn };
  };

  it("部分保存の出典行を tool の前に書き換えず、確定時だけ更新する", async () => {
    const addMessage = vi.fn();
    const assertCurrent = vi.fn();
    const { reservation } = setup({
      addMessage,
      assertCurrent,
      resume: { alreadyReserved: true, replacePartial: true },
    });
    await expect(
      reservation.before("create_snippet", "tool", true),
    ).resolves.toBeNull();
    expect(assertCurrent).toHaveBeenCalledOnce();
    expect(reservation.reserved).toBe(true);
    expect(addMessage).not.toHaveBeenCalled();
    await reservation.persist("s1", "続き", {});
    expect(addMessage).toHaveBeenCalledExactlyOnceWith(
      "s1",
      "assistant",
      "続き",
      expect.objectContaining({
        replaceReservedAssistant: true,
        replacePartialAssistant: true,
      }),
    );
  });

  it.each([false, true])(
    "closes after settling the reserved assistant row (notification rejects: %s)",
    async (rejects) => {
      const order: string[] = [];
      const addMessage = vi
        .fn()
        .mockResolvedValueOnce({})
        .mockImplementationOnce(async () => {
          await Promise.resolve();
          order.push("settle");
        });
      const { reservation } = setup({ addMessage });
      await reservation.before("create_snippet", "t1", true);
      reservation.observeText("partial answer");
      const agentRun = {
        start: vi.fn(),
        recorded: vi.fn(),
        finalizing: vi.fn(),
        finalized: vi.fn(),
        closed: vi.fn(async (word) => {
          order.push(word);
          if (rejects) throw new Error("notifier unavailable");
        }),
      };

      await reservation.finalizeAfterFailure(
        new Error("request error"),
        "provider rejected",
        "model-x",
        agentRun,
      );

      expect(order).toEqual(["settle", "provider_error"]);
      expect(agentRun.closed).toHaveBeenCalledOnce();
      expect(addMessage).toHaveBeenLastCalledWith(
        "s1",
        "assistant",
        "partial answer",
        expect.objectContaining({
          metadata: JSON.stringify({ runtime_error: "provider rejected" }),
          replaceReservedAssistant: true,
        }),
      );
    },
  );

  it.each(cliFailureCases)(
    "CLI の失敗の行の保存: %s %s",
    async (locale, message, expected, _kind, model) => {
      const { changeUiLanguage } = await import("@/lib/i18n");
      await import("@/features/chat/cliApi");
      await changeUiLanguage(locale);
      const addMessage = vi.fn().mockResolvedValue({});
      const { reservation } = setup({ addMessage });
      try {
        await reservation.before("create_snippet", "t1", true);
        await reservation.finalizeAfterFailure(
          new Error(message),
          message,
          model,
        );
        expect(addMessage).toHaveBeenLastCalledWith(
          "s1",
          "assistant",
          "",
          expect.objectContaining({
            metadata: JSON.stringify({ runtime_error: expected }),
            replaceReservedAssistant: true,
          }),
        );
      } finally {
        await changeUiLanguage("ja");
      }
    },
  );

  it("settles the reserved assistant row without a notifier", async () => {
    const addMessage = vi.fn().mockResolvedValue({});
    const { reservation } = setup({ addMessage });
    await reservation.before("create_snippet", "t1", true);

    await reservation.finalizeAfterFailure(
      new Error("request error"),
      "provider rejected",
      "model-x",
    );

    expect(addMessage).toHaveBeenLastCalledWith(
      "s1",
      "assistant",
      "",
      expect.objectContaining({
        metadata: JSON.stringify({ runtime_error: "provider rejected" }),
        replaceReservedAssistant: true,
      }),
    );
  });

  it.each(["create_snippet", "create_codex_entry"])(
    "reserves the source row for %s only with a grant for this message and call",
    async (name) => {
      const addMessage = vi.fn().mockResolvedValue({});
      const listMessages = vi.fn().mockResolvedValue([]);
      const { reservation } = setup({ addMessage, listMessages });
      const writer = vi.fn().mockResolvedValue({ name, toolCallId: "t1" });
      const run = createGuardedExecuteTool({
        executeTool: writer,
        assertTurnAuthority: () => {},
        handleAskUserTool: () => null,
        runResearchSubagent: () => null,
        beforeExecute: reservation.before,
        fullyInjectedIds: new Set(),
        chatMessageId: "a1",
      });
      const grant = {
        capability: "main-capability",
        executionId: "exec",
        chatMessageId: "a1",
        mainOwnedProvenanceId: "provenance",
      };
      const params = { title: "Note", approved: true };
      for (const authorization of [
        undefined,
        { ...grant, chatMessageId: undefined },
        { ...grant, executionId: "" },
        { ...grant, chatMessageId: "other-message" },
        { ...grant, toolCallId: "other-call" },
      ]) {
        const result = await run(name, "t1", params, authorization);
        expect(result.error).toBe(
          "The tool input contains unsupported fields. Remove fields not listed in the tool schema and try again.",
        );
      }
      expect(addMessage).not.toHaveBeenCalled();
      expect(listMessages).not.toHaveBeenCalled();
      expect(writer).not.toHaveBeenCalled();
      expect(reservation.reserved).toBe(false);

      await run(name, "t1", params, grant);
      expect(addMessage).toHaveBeenCalledExactlyOnceWith(
        "s1",
        "assistant",
        "",
        expect.objectContaining({ id: grant.chatMessageId }),
      );
      expect(writer).toHaveBeenCalledExactlyOnceWith(name, "t1", params, grant);
    },
  );

  it("treats the row as reserved when the write failed after the INSERT", async () => {
    const addMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("session update failed"))
      .mockResolvedValue({});
    const listMessages = vi.fn(() => Promise.resolve([{ id: "a1" }]));
    const { reservation } = setup({ addMessage, listMessages });

    const failed = await reservation.before("create_snippet", "t1", true);
    expect(failed?.error).toContain("session update failed");
    expect(reservation.reserved).toBe(true);

    await reservation.persist("s1", "done", {});
    expect(addMessage).toHaveBeenLastCalledWith(
      "s1",
      "assistant",
      "done",
      expect.objectContaining({ id: "a1", replaceReservedAssistant: true }),
    );
  });

  it("stays unreserved but still finalizes by UPSERT when the failed write left no row", async () => {
    const addMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("insert failed"))
      .mockResolvedValue({});
    const { reservation } = setup({ addMessage });

    await reservation.before("create_snippet", "t1", true);
    expect(reservation.reserved).toBe(false);
    // 判定が外れて行が実在しても衝突しないよう、試みた後は UPSERT（無ければ INSERT）。
    await reservation.persist("s1", "done", {});
    expect(addMessage.mock.lastCall?.[3]).toMatchObject({
      replaceReservedAssistant: true,
    });
  });

  it("assumes the row may exist when its presence cannot be read", async () => {
    const addMessage = vi.fn().mockRejectedValueOnce(new Error("x"));
    const listMessages = vi.fn(() => Promise.reject(new Error("read failed")));
    const { reservation } = setup({ addMessage, listMessages });

    await reservation.before("create_codex_entry", "t1", true);
    expect(reservation.reserved).toBe(true);
  });

  it("settles an abandoned reserved row as stopped with the observed text", async () => {
    const addMessage = vi.fn().mockResolvedValue({});
    const { reservation } = setup({ addMessage });
    await reservation.before("create_snippet", "t1", true);
    reservation.observeText("途中");
    reservation.observeText("まで");

    await reservation.settleAbandoned("model-x");
    await reservation.settleAbandoned("model-x");

    expect(addMessage).toHaveBeenCalledTimes(2);
    expect(addMessage).toHaveBeenLastCalledWith(
      "s1",
      "assistant",
      "途中まで",
      expect.objectContaining({
        model: "model-x",
        metadata: JSON.stringify({ stopped: true }),
        replaceReservedAssistant: true,
      }),
    );
  });

  it("予約した応答行の書込みが保留中でも放棄を一度だけ通知する", async () => {
    let finishWrite!: () => void;
    const pendingWrite = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const addMessage = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockReturnValueOnce(pendingWrite);
    const onAbandoned = vi.fn(async () => {});
    const { reservation } = setup({ addMessage, onAbandoned });
    await reservation.before("create_snippet", "t1", true);

    const settlement = reservation.settleAbandoned("model-x");
    try {
      await Promise.resolve();
      expect(addMessage).toHaveBeenCalledTimes(2);
      expect(onAbandoned).toHaveBeenCalledOnce();
      expect(onAbandoned.mock.invocationCallOrder[0]).toBeGreaterThan(
        addMessage.mock.invocationCallOrder[1],
      );
    } finally {
      finishWrite();
      await settlement;
    }

    await reservation.settleAbandoned("model-x");
    expect(addMessage).toHaveBeenCalledTimes(2);
    expect(onAbandoned).toHaveBeenCalledOnce();
  });

  it("keeps the store metadata (tool_calls) under the stopped marker", async () => {
    const addMessage = vi.fn().mockResolvedValue({});
    const { reservation } = setup({
      addMessage,
      content: "本文",
      metadata: JSON.stringify({ tool_calls: [{ name: "create_snippet" }] }),
    });
    await reservation.before("create_snippet", "t1", true);

    await reservation.settleAbandoned("model-x");

    expect(addMessage).toHaveBeenLastCalledWith(
      "s1",
      "assistant",
      "本文",
      expect.objectContaining({
        metadata: JSON.stringify({
          tool_calls: [{ name: "create_snippet" }],
          stopped: true,
        }),
      }),
    );
  });

  it.each([
    ["license restricts writes", () => (gates.licenseRestricted = true)],
    ["a quiescence lease is held", () => (gates.quiescent = false)],
  ])("does not settle an abandoned row while %s", async (_label, arrange) => {
    const addMessage = vi.fn().mockResolvedValue({});
    const { reservation } = setup({ addMessage });
    await reservation.before("create_snippet", "t1", true);
    arrange();

    await reservation.settleAbandoned("model-x");

    expect(addMessage).toHaveBeenCalledTimes(1);
  });

  it("does not settle an abandoned row once the captured project is gone", async () => {
    const addMessage = vi.fn().mockResolvedValue({});
    const { reservation } = setup({ addMessage, guards: [() => false] });
    await reservation.before("create_snippet", "t1", true);

    await reservation.settleAbandoned("model-x");

    expect(addMessage).toHaveBeenCalledTimes(1);
  });

  it("does nothing on abandon when no row was reserved", async () => {
    const addMessage = vi.fn().mockResolvedValue({});
    const { reservation } = setup({ addMessage });
    await reservation.before("search", "t1", true);

    await reservation.settleAbandoned("model-x");

    expect(addMessage).not.toHaveBeenCalled();
  });
});

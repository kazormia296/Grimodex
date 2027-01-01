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
  replacesOriginalReply,
  sendableHistory,
} from "./chatAssistantRowReservation";
import { replacementCreatedAt, replaceReplyRow } from "./chatTurnUserRow";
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

  // 作り直しで上限に達した返答は、次の送信では使わない（元の返答と並ぶとき）。
  // 保存と画面には両方が残るが、送る物は従来と同じ（元の返答だけ）。
  it("sends the same history when a limited regeneration follows a normal reply", () => {
    expect(
      sendableHistory([
        m("u1", "user", "q1"),
        m("a1c", "assistant", "正常の返事"),
        m("a1b", "assistant", "上限の返事", { output_truncated: true }),
        m("u2", "user", "q2"),
      ]).map((x) => x.id),
    ).toEqual(["u1", "a1c", "u2"]);
  });

  it("sends the same history when the earlier turn is gone and a limited reply remains", () => {
    expect(
      sendableHistory([
        m("u0", "user", "q0"),
        m("a0", "assistant", "返事0"),
        m("a1b", "assistant", "上限の返事", { output_truncated: true }),
        m("u2", "user", "q2"),
      ]).map((x) => x.id),
    ).toEqual(["u0", "a0", "u2"]);
  });

  // 保存 → 読み直し → 次の送信の順。置き換えた返答は、読み直しても画面と同じ位置に入る。
  it("sends the same history after a reload as on screen when a regenerated reply replaces the original", () => {
    const row = (
      id: string,
      role: "user" | "assistant",
      content: string,
      createdAt: string,
      metadata?: Record<string, unknown>,
    ) => ({
      id,
      sessionId: "session-1",
      role,
      content,
      createdAt,
      ...(metadata ? { metadata: JSON.stringify(metadata) } : {}),
    });
    const before = [
      row("u1", "user", "q1", "2027-01-01T00:00:00.000Z"),
      row("O", "assistant", "元の返事", "2027-01-01T00:00:01.000Z"),
      row("P", "assistant", "途中の返事", "2027-01-01T00:00:05.000Z", {
        output_truncated: true,
      }),
    ];
    const createdAt = replacementCreatedAt(before, "O")!;
    const N = row("N", "assistant", "新しい返事", createdAt);
    const screen = replaceReplyRow([...before, N], "O", "N");
    const saved = [...before.filter((x) => x.id !== "O"), N];
    const reloaded = [...saved].sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
    );
    expect(reloaded.map((x) => x.id)).toEqual(screen.map((x) => x.id));
    expect(sendableHistory(reloaded).map((x) => x.id)).toEqual(
      sendableHistory(screen).map((x) => x.id),
    );
    expect(
      sendableHistory([
        ...reloaded,
        row("u2", "user", "q2", "2027-01-01T00:00:09.000Z"),
      ]).map((x) => x.id),
    ).toEqual(["u1", "N", "u2"]);
  });

  it("keeps the regenerated reply's time unchanged when nothing follows the original", () => {
    expect(
      replacementCreatedAt(
        [
          { id: "u1", role: "user", createdAt: "2027-01-01T00:00:00.000Z" },
          { id: "O", role: "assistant", createdAt: "2027-01-01T00:00:01.000Z" },
        ] as never,
        "O",
      ),
    ).toBeNull();
  });
});

describe("createAssistantRowReservation", () => {
  beforeEach(() => {
    gates.licenseRestricted = false;
    gates.quiescent = true;
  });
  it("置き換えない返答は、作り直しの回で早い予約の行が無いときだけ仕上げの時刻で保存し、店の行も移す", async () => {
    const addMessage = vi.fn(async () => ({}) as never);
    const settleStored = vi.fn();
    const reservation = createAssistantRowReservation({
      chatApi: {
        addMessage: addMessage as never,
        listMessages: vi.fn(() => Promise.resolve([])) as never,
      },
      getSessionId: () => "s1",
      message: { id: "a1", createdAt: "2026-11-18T00:00:00.000Z" },
      getMessages: () => [],
      assertCurrent: () => {},
      writeGuards: [() => true],
      regeneratesReply: { keptCreatedAt: null },
      settleStored,
      debugLog: { warn: vi.fn() },
      errorDetail: (error) => String(error),
    });
    await reservation.persist("s1", "途中の本文", {
      settledAt: "2026-12-31T00:00:00.000Z",
    });
    expect(addMessage).toHaveBeenCalledWith(
      "s1",
      "assistant",
      "途中の本文",
      expect.objectContaining({
        id: "a1",
        createdAt: "2026-12-31T00:00:00.000Z",
      }),
    );
    expect(settleStored).toHaveBeenCalledWith("a1", "2026-12-31T00:00:00.000Z");
  });
  it("書込みの出典の行を置けなかった作り直しも、置き換えない返答は仕上げの時刻で保存し、店の行も移す", async () => {
    const addMessage = vi
      .fn(async () => ({}) as never)
      .mockRejectedValueOnce(new Error("insert failed") as never);
    const settleStored = vi.fn();
    const reservation = createAssistantRowReservation({
      chatApi: {
        addMessage: addMessage as never,
        listMessages: vi.fn(() => Promise.resolve([])) as never,
      },
      getSessionId: () => "s1",
      message: { id: "a1", createdAt: "2026-11-18T00:00:00.000Z" },
      getMessages: () => [],
      assertCurrent: () => {},
      writeGuards: [() => true],
      regeneratesReply: { keptCreatedAt: null },
      settleStored,
      debugLog: { warn: vi.fn() },
      errorDetail: (error) => String(error),
    });
    const failed = await reservation.before("create_snippet", "tool-1", true);
    expect(failed).not.toBeNull();
    expect(reservation.reserved).toBe(false);
    await reservation.persist("s1", "途中の本文", {
      settledAt: "2026-12-31T00:00:00.000Z",
    });
    expect(addMessage).toHaveBeenLastCalledWith(
      "s1",
      "assistant",
      "途中の本文",
      expect.objectContaining({
        id: "a1",
        createdAt: "2026-12-31T00:00:00.000Z",
      }),
    );
    expect(settleStored).toHaveBeenCalledWith("a1", "2026-12-31T00:00:00.000Z");
  });

  it("作り直しでない回は、途中で切れた返答も元の時刻のまま保存し、店の行も動かさない", async () => {
    const addMessage = vi.fn(async () => ({}) as never);
    const settleStored = vi.fn();
    const reservation = createAssistantRowReservation({
      chatApi: {
        addMessage: addMessage as never,
        listMessages: vi.fn(() => Promise.resolve([])) as never,
      },
      getSessionId: () => "s1",
      message: { id: "a1", createdAt: "2026-11-18T00:00:00.000Z" },
      getMessages: () => [],
      assertCurrent: () => {},
      writeGuards: [() => true],
      settleStored,
      debugLog: { warn: vi.fn() },
      errorDetail: (error) => String(error),
    });
    await reservation.persist("s1", "途中の本文", {
      settledAt: "2026-12-31T00:00:00.000Z",
    });
    expect(addMessage).toHaveBeenCalledWith(
      "s1",
      "assistant",
      "途中の本文",
      expect.objectContaining({
        id: "a1",
        createdAt: "2026-11-18T00:00:00.000Z",
      }),
    );
    expect(settleStored).not.toHaveBeenCalled();
  });
  it.each([
    {
      name: "書込みの出典の行がある回は、途中で止めても置き換える",
      turn: { reserved: true, normalEnd: false, hasBody: true },
      expected: true,
    },
    {
      name: "書込みの出典の行がある回は、本文が無くても置き換える",
      turn: { reserved: true, normalEnd: false, hasBody: false },
      expected: true,
    },
    {
      name: "予約の無い回は、途中で切れたら元の返答を残す",
      turn: { reserved: false, normalEnd: false, hasBody: true },
      expected: false,
    },
    {
      name: "予約の無い回は、普通に答え終わった時だけ置き換える",
      turn: { reserved: false, normalEnd: true, hasBody: true },
      expected: true,
    },
    {
      name: "予約の無い回は、普通に答え終わっても本文が無ければ残す",
      turn: { reserved: false, normalEnd: true, hasBody: false },
      expected: false,
    },
    {
      name: "承認の満了は、本文があれば置き換える",
      turn: {
        reserved: false,
        normalEnd: false,
        hasBody: true,
        approvalTimedOut: true,
      },
      expected: true,
    },
  ])("$name", ({ turn, expected }) => {
    expect(replacesOriginalReply(turn)).toBe(expected);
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

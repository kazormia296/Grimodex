import { describe, expect, it } from "vitest";
import { sendableHistory } from "./chatAssistantRowReservation";
import { CLI_INPUT_RETURNED } from "./chatMessageMetadata";

describe("sendableHistory の返却行と再生成", () => {
  const user = { role: "user", content: "質問" } as const;
  const returned = {
    ...user,
    metadata: JSON.stringify({ runtime_error: CLI_INPUT_RETURNED }),
  };
  const original = { role: "assistant", content: "元の返答" } as const;
  const summary = {
    role: "assistant",
    content: "要約",
    metadata: JSON.stringify({ summary_id: "summary" }),
  } as const;
  const header = (generation: number) =>
    `<!-- gen=${generation} source_msg_count=1 last_msg_id=a generated_at=b -->`;

  it.each([
    { missing_terminal: true },
    { output_truncated: true },
    { stop_reason: "missing_terminal" },
    { stop_reason: "max_tokens" },
    { stop_reason: "other" },
    { stop_reason: "tool_use" },
    { missing_terminal: true, stop_reason: "end_turn" },
    { output_truncated: true, stop_reason: "completed" },
    { runtime_error: "error" },
    { stopped: true },
  ])(
    "返却した user は数えず、送信済み user 直後の本文だけ残す: %j",
    (flags) => {
      const partial = {
        role: "assistant",
        content: "途中",
        metadata: JSON.stringify(flags),
      } as const;
      expect(
        sendableHistory([user, original, returned, summary, partial]),
      ).toEqual([user, original, summary]);
      expect(sendableHistory([returned, user, summary, partial])).toEqual([
        user,
        summary,
        partial,
      ]);
    },
  );

  it.each(["end_turn", "completed", "stop", "stop_sequence"])(
    "正常な %s の続きは返却行を除いた後も残す",
    (reason) => {
      const continuation = {
        ...original,
        content: "続き",
        metadata: JSON.stringify({
          missing_terminal: false,
          output_truncated: false,
          stop_reason: reason,
        }),
      };
      expect(sendableHistory([user, original, returned, continuation])).toEqual(
        [user, original, continuation],
      );
    },
  );

  it("要約の印は最新の世代だけ送り、並びや時刻が前後しても世代で選ぶ", () => {
    const marker = (generation: number, createdAt: string) => ({
      ...summary,
      content: `${header(generation)}\n\n要約`,
      createdAt,
    });
    const older = marker(1, "2026-01-02T00:00:00.000Z");
    const newest = marker(2, "2026-01-01T00:00:00.000Z");
    expect(sendableHistory([user, older, original, newest])).toEqual([
      user,
      original,
      newest,
    ]);
    expect(sendableHistory([user, newest, original, older])).toEqual([
      user,
      newest,
      original,
    ]);
  });

  const later = { role: "user", content: "次の質問" } as const;
  const silent = { role: "assistant", content: "" } as const;
  const kept = {
    role: "assistant",
    content: "途中",
    metadata: JSON.stringify({ output_truncated: true }),
  } as const;

  it("空の返答の後の途中の返答は、見える返答がそれだけなので、user への返答として送る", () => {
    expect(sendableHistory([user, silent, kept, later])).toEqual([
      user,
      kept,
      later,
    ]);
  });

  it("本文のある元の返答の後の途中の返答は送らない", () => {
    expect(sendableHistory([user, original, kept, later])).toEqual([
      user,
      original,
      later,
    ]);
  });

  it.each([
    {
      name: "道具だけの返答の後の普通の返答は、今までどおり送る",
      reply: original,
    },
    {
      name: "道具だけの返答の後の途中の返答も、今までどおり送る",
      reply: kept,
    },
  ])("$name", ({ reply }) => {
    const toolsOnly = {
      role: "assistant",
      content: "",
      metadata: JSON.stringify({ tool_calls: [{ name: "probe" }] }),
    } as const;
    expect(sendableHistory([user, toolsOnly, reply, later])).toEqual([
      user,
      reply,
      later,
    ]);
  });

  it("元の返答を消した後の途中の返答は、直前の user への返答として送る", () => {
    expect(sendableHistory([user, kept, later])).toEqual([user, kept, later]);
  });
});

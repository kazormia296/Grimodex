import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@/features/chat/chatTypes";
import {
  keptReplyCreatedAt,
  replacementCreatedAt,
  settleReplyRow,
} from "./chatTurnUserRow";

const base = Date.UTC(2025, 0, 1);
/** 基準からのミリ秒を、保存と同じ ISO の形にする。 */
const at = (ms: number): string => new Date(base + ms).toISOString();

function row(id: string, role: ChatMessage["role"], ms: number): ChatMessage {
  return {
    id,
    sessionId: "s",
    role,
    content: id,
    createdAt: at(ms),
  } as ChatMessage;
}

/** 要約のマーカー。要約した時刻（周りの行より新しい）を持って、途中に入る。 */
const marker = (ms: number): ChatMessage => ({
  ...row("marker", "assistant", ms),
  metadata: JSON.stringify({ summary_id: "s1" }),
});

describe("replacementCreatedAt", () => {
  it("置き換える返答は、元の返答の 1ms 後にする", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 1000),
      row("u2", "user", 3000),
    ];
    expect(replacementCreatedAt(rows, "a1")).toBe(at(1001));
  });

  it("元の返答が末尾なら null（仕上げの時刻を使う）", () => {
    const rows = [row("u1", "user", 0), row("a1", "assistant", 1000)];
    expect(replacementCreatedAt(rows, "a1")).toBeNull();
  });
});

describe("keptReplyCreatedAt", () => {
  it("元の返答が末尾なら null（仕上げの時刻を使う）", () => {
    const rows = [row("u1", "user", 0), row("a1", "assistant", 1000)];
    expect(keptReplyCreatedAt(rows, "a1")).toBeNull();
  });

  it("後ろが途中の返答だけなら null（仕上げの時刻を使う）", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 1000),
      row("p1", "assistant", 1500),
    ];
    expect(keptReplyCreatedAt(rows, "a1")).toBeNull();
  });

  it("後ろの行（作者の発言）との真ん中の時刻にする", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 1000),
      row("u2", "user", 3000),
    ];
    expect(keptReplyCreatedAt(rows, "a1")).toBe(at(2000));
  });

  it("真ん中はミリ秒で切り捨てる", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 1000),
      row("u2", "user", 2001),
    ];
    expect(keptReplyCreatedAt(rows, "a1")).toBe(at(1500));
  });

  it("2 個目の途中の返答は、1 個目と後ろの行の真ん中になり、起きた順に並ぶ", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 1000),
      row("p1", "assistant", 2000),
      row("u2", "user", 3000),
    ];
    const second = keptReplyCreatedAt(rows, "a1");
    expect(second).toBe(at(2500));
    expect(Date.parse(second!)).toBeGreaterThan(Date.parse(at(2000)));
    expect(Date.parse(second!)).toBeLessThan(Date.parse(at(3000)));
  });

  it("真ん中が取れない（差が 1ms 以下）時は、後ろの行の 1ms 前にする", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 1000),
      row("u2", "user", 1001),
    ];
    expect(keptReplyCreatedAt(rows, "a1")).toBe(at(1000));
  });

  it("失敗した行が古い時刻のまま後ろの行の手前にあっても、元の返答より後の時刻にする", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 10_000),
      row("u2", "user", 20_000),
      row("a2", "assistant", 30_000),
      row("failed", "assistant", 10_001),
      row("u3", "user", 40_000),
      row("a3", "assistant", 50_000),
    ];
    expect(keptReplyCreatedAt(rows, "a2")).toBe(at(35_000));
  });

  it("要約のマーカーの時刻は、手前の行の時刻に数えない", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 1000),
      marker(100_000),
      row("u2", "user", 2000),
      row("a2", "assistant", 3000),
      row("u3", "user", 4000),
    ];
    expect(keptReplyCreatedAt(rows, "a1")).toBe(at(1500));
    expect(keptReplyCreatedAt(rows, "a2")).toBe(at(3500));
  });

  it("古い時刻のまま後ろにある失敗した行を作り直しても、手前の発言より後の時刻にする", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 3000),
      row("u2", "user", 190_000),
      row("failed", "assistant", 3001),
      row("u3", "user", 200_000),
    ];
    expect(keptReplyCreatedAt(rows, "failed")).toBe(at(195_000));
  });

  it("後ろの行の時刻が手前の行より新しくない時は null（仕上げの時刻を使う）", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 1000),
      row("u2", "user", 1000),
    ];
    expect(keptReplyCreatedAt(rows, "a1")).toBeNull();
  });
});

describe("settleReplyRow", () => {
  it("要約のマーカーの手前では止まらず、元の返答の直後に入る", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 1000),
      marker(100_000),
      row("u2", "user", 2000),
      row("a2", "assistant", 3000),
      row("u3", "user", 4000),
      row("a3", "assistant", 5000),
      row("p", "assistant", 3001),
    ];
    expect(
      settleReplyRow(rows, "p", at(3500)).map((message) => message.id),
    ).toEqual(["u1", "a1", "marker", "u2", "a2", "p", "u3", "a3"]);
  });

  it("失敗した行が古い時刻のまま末尾にあっても、時刻の順の位置に入る", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 10_000),
      row("u2", "user", 20_000),
      row("a2", "assistant", 30_000),
      row("u3", "user", 40_000),
      row("failed", "assistant", 10_001),
      row("p", "assistant", 30_001),
    ];
    expect(
      settleReplyRow(rows, "p", at(35_000)).map((message) => message.id),
    ).toEqual(["u1", "a1", "u2", "a2", "p", "u3", "failed"]);
  });

  it("残す返答は、時刻の順の位置（後ろの行の前）に入る", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 1000),
      row("u2", "user", 3000),
    ];
    const settled = settleReplyRow(
      [...rows, row("p1", "assistant", 2000)],
      "p1",
      at(2000),
    );
    expect(settled.map((message) => message.id)).toEqual([
      "u1",
      "a1",
      "p1",
      "u2",
    ]);
  });

  it("後ろに行が無い（時刻が一番新しい）残す返答は、末尾に入る", () => {
    const rows = [row("u1", "user", 0), row("a1", "assistant", 1000)];
    const settled = settleReplyRow(
      [...rows, row("p1", "assistant", 5000)],
      "p1",
      at(6000),
    );
    expect(settled.map((message) => message.id)).toEqual(["u1", "a1", "p1"]);
    expect(settled[2]!.createdAt).toBe(at(6000));
  });

  it("同じ時刻の行があれば、その後ろに入る", () => {
    const rows = [
      row("u1", "user", 0),
      row("a1", "assistant", 1000),
      row("p1", "assistant", 2000),
      row("u2", "user", 3000),
    ];
    const settled = settleReplyRow(
      rows.concat([row("p2", "assistant", 3500)]),
      "p2",
      at(2000),
    );
    expect(settled.map((message) => message.id)).toEqual([
      "u1",
      "a1",
      "p1",
      "p2",
      "u2",
    ]);
  });
});

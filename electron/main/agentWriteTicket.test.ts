import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentWriteCounter } from "./agentWriteTicket.js";

const counter = () => createAgentWriteCounter({ now: Date.now });

afterEach(() => {
  vi.useRealTimers();
});

describe("書込みの札", () => {
  it("期限ちょうどは始められ、期限を過ぎた札だけを断る", () => {
    vi.useFakeTimers();
    const writes = counter();
    const atLimit = writes.open();
    const late = writes.open();
    const unarmed = writes.open();
    atLimit.arm(Date.now() + 10);
    late.arm(Date.now() + 10);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10);
    const finish = atLimit.start();
    finish();
    vi.advanceTimersByTime(1);
    expect(() => late.start()).toThrow();
    expect(writes.running).toBe(0);
    const end = unarmed.start();
    expect(writes.running).toBe(1);
    end();
  });

  it("タイマーが動かなくても渡した時計で期限を判定する", () => {
    let now = 10;
    const writes = createAgentWriteCounter({ now: () => now });
    const ticket = writes.open();
    ticket.arm(20);
    now = 21;
    expect(() => ticket.start()).toThrow();
    expect(writes.running).toBe(0);
  });

  it("arm された期限が有限の数でなければ、期限なしにせず始める前に断る", () => {
    const writes = counter();
    for (const deadline of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      const ticket = writes.open();
      ticket.arm(deadline);
      expect(() => ticket.start()).toThrow("AGENT_WRITE_TICKET_UNAVAILABLE");
    }
    expect(writes.running).toBe(0);
  });

  it("未使用の札は取消しを通知し、その後の開始を断る", () => {
    const writes = counter();
    const ticket = writes.open();
    expect(ticket.signal.aborted).toBe(false);
    expect(ticket.revoke()).toBe("not-started");
    expect(ticket.signal.aborted).toBe(true);
    expect(() => ticket.start()).toThrow();
    expect(writes.running).toBe(0);
  });

  it("時計が期限より前でも取消しを優先する", () => {
    const writes = createAgentWriteCounter({ now: () => 10 });
    const ticket = writes.open();
    ticket.arm(20);
    ticket.revoke();
    expect(() => ticket.start()).toThrow();
    expect(writes.running).toBe(0);
  });

  it("開始済みの札は取り消さず、完了まで数える", () => {
    const writes = counter();
    const ticket = writes.open();
    const finish = ticket.start();
    expect(ticket.revoke()).toBe("started");
    expect(ticket.signal.aborted).toBe(false);
    expect(writes.running).toBe(1);
    finish();
    expect(writes.running).toBe(0);
  });

  it("回を閉じると前後の未使用の札を取り消し、開始済みの札は数え続ける", () => {
    const writes = counter();
    const active = writes.open();
    const finish = active.start();
    const pending = writes.open();
    writes.closeAll();
    for (const ticket of [pending, writes.open()]) {
      expect(ticket.signal.aborted).toBe(true);
      expect(() => ticket.start()).toThrow();
    }
    expect(active.signal.aborted).toBe(false);
    expect(writes.running).toBe(1);
    finish();
    expect(writes.running).toBe(0);
  });

  it("同じ札は完了の前後とも二度目の開始を断る", () => {
    const writes = counter();
    const ticket = writes.open();
    const finish = ticket.start();
    expect(() => ticket.start()).toThrow();
    expect(writes.running).toBe(1);
    finish();
    expect(() => ticket.start()).toThrow();
    expect(writes.running).toBe(0);
  });
});

describe("回ごとの書込みの数", () => {
  it("開始から終わりの呼び出しまでだけ数える", async () => {
    const writes = counter();
    const ticket = writes.open();
    expect(writes.running).toBe(0);
    const finish = ticket.start();
    await Promise.resolve();
    expect(writes.running).toBe(1);
    finish();
    expect(writes.running).toBe(0);
  });

  it("終わりを二度呼んでも他の札の分を引かず、負にもならない", () => {
    const writes = counter();
    const first = writes.open().start();
    const second = writes.open().start();
    expect(writes.running).toBe(2);
    first();
    first();
    expect(writes.running).toBe(1);
    second();
    second();
    expect(writes.running).toBe(0);
  });

  it("最後の書込みまで待ち、上限で待ちを終えても数は変えない", async () => {
    vi.useFakeTimers();
    const writes = counter();
    await expect(writes.whenIdle(10)).resolves.toBe("idle");
    expect(vi.getTimerCount()).toBe(0);
    const first = writes.open().start();
    const second = writes.open().start();
    const result = vi.fn();
    void writes.whenIdle(10).then(result);
    expect(vi.getTimerCount()).toBe(1);
    const longer = writes.whenIdle(20);
    first();
    await vi.advanceTimersByTimeAsync(9);
    expect(result).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toHaveBeenCalledExactlyOnceWith("timeout");
    expect(writes.running).toBe(1);
    second();
    await expect(longer).resolves.toBe("idle");
    expect(vi.getTimerCount()).toBe(0);
  });
});

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { useChatStore } from "../chatStore";
import { ChatInput } from "./ChatInput";

const original = useChatStore.getState().stopGeneration;

afterEach(() => {
  cleanup();
  useChatStore.setState({
    isRateLimitRetryPending: false,
    stopGeneration: original,
  });
});

async function mount(width: number, height: number) {
  await page.viewport(width, height);
  const spy = vi.fn(original);
  useChatStore.setState({ isRateLimitRetryPending: true, stopGeneration: spy });
  render(<ChatInput onSend={async () => true} />);
  await document.fonts.ready;
  return { spy, stop: screen.getByTestId("chat-stop") };
}

function measure(stop: HTMLElement) {
  const toolbar = screen.getByTestId("chat-input-toolbar");
  const right =
    toolbar.getBoundingClientRect().right -
    parseFloat(getComputedStyle(toolbar).paddingRight);
  const send = screen.getByTestId("chat-send").getBoundingClientRect();
  const rect = stop.getBoundingClientRect();
  const hit = document.elementFromPoint(
    rect.left + rect.width / 2,
    rect.top + rect.height / 2,
  );
  return {
    gap: send.left - rect.right,
    rightError: Math.abs(send.right - right),
    stopWidth: rect.width,
    hitsStop: stop.contains(hit),
  };
}

for (const [width, height] of [
  [320, 720],
  [480, 900],
]) {
  it(`A10 ${width}px で停止と送信が重ならず送信は右端に揃う`, async () => {
    const { stop } = await mount(width, height);
    const { gap, rightError } = measure(stop);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(rightError).toBeLessThanOrEqual(0.75);
  });

  it(`A11 ${width}px で停止に幅があり中心を押せる`, async () => {
    const { stop } = await mount(width, height);
    const { stopWidth, hitsStop } = measure(stop);
    expect(stopWidth).toBeGreaterThan(0);
    expect(hitsStop).toBe(true);
  });

  it(`A12 ${width}px で停止を押すと一度だけ停止する`, async () => {
    const { stop, spy } = await mount(width, height);
    await act(async () => userEvent.click(stop, { timeout: 8_000 }));
    expect(spy).toHaveBeenCalledOnce();
  }, 12_000);
}

it("A16 参考: 幅 120px での配置と中心のヒット先", async () => {
  const { stop } = await mount(120, 720);
  console.log("120px", JSON.stringify(measure(stop)));
});

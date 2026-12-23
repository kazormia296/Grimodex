import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { useChatStore } from "@/features/chat/chatStore";
import { PhoneChatSurface } from "./PhoneChatSurface";

afterEach(() => {
  cleanup();
  useChatStore.setState({ isRateLimitRetryPending: false });
});

async function mount() {
  await page.viewport(320, 720);
  useChatStore.setState({ isRateLimitRetryPending: true });
  const { container } = render(
    <PhoneChatSurface messages={[]} onSend={async () => {}} />,
  );
  await document.fonts.ready;
  const form = container.querySelector("[data-phone-chat-composer]")!;
  const stop = form.querySelector("[data-phone-chat-stop]")!;
  return { form, stop };
}

it("A13 幅 320px で入力欄、停止、送信が重ならない", async () => {
  const { form, stop } = await mount();
  const input = form.querySelector("textarea")!.getBoundingClientRect();
  const send = form
    .querySelector('button[type="submit"]')!
    .getBoundingClientRect();
  const rect = stop.getBoundingClientRect();
  expect(input.right).toBeLessThanOrEqual(rect.left);
  expect(rect.right).toBeLessThanOrEqual(send.left);
});

it("A14 幅 320px で停止の中心を押せる", async () => {
  const { stop } = await mount();
  const rect = stop.getBoundingClientRect();
  const hit = document.elementFromPoint(
    rect.left + rect.width / 2,
    rect.top + rect.height / 2,
  );
  expect(stop.contains(hit)).toBe(true);
});

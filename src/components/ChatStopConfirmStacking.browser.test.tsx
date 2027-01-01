import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { afterEach, expect, it, vi } from "vitest";
import "@/index.css";
import "@/lib/i18n";
import {
  confirmStopActiveTurn,
  useChatStopConfirmStore,
} from "@/application/lifecycle/chatStopConfirm";
import { registerActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import { AnimatedOverlay } from "./ui/animated-overlay";
import { ChatStopConfirmHost } from "./ChatStopConfirmHost";

afterEach(() => {
  useChatStopConfirmStore.getState().request?.answer(false);
  registerActiveTurnStopper({ isActive: () => false, stop: vi.fn() });
  cleanup();
});

it("開いている窓の上に出て押せ、Escape は確認だけを閉じる", async () => {
  registerActiveTurnStopper({ isActive: () => true, stop: vi.fn() });
  const closeBelow = vi.fn();
  render(
    <>
      <AnimatedOverlay
        open
        onClose={closeBelow}
        className="h-[80vh] w-[80vw] bg-background"
      >
        <input aria-label="下の入力" defaultValue="Volume 2" />
      </AnimatedOverlay>
      <ChatStopConfirmHost />
    </>,
  );
  let decision!: ReturnType<typeof confirmStopActiveTurn>;
  act(() => {
    decision = confirmStopActiveTurn("switch", "project_switch");
  });
  const accept = await screen.findByTestId("chat-stop-confirm-accept");
  await waitFor(() => {
    const box = accept.getBoundingClientRect();
    const hit = document.elementFromPoint(
      box.left + box.width / 2,
      box.top + box.height / 2,
    );
    expect(hit).toBe(accept);
  });
  await waitFor(() =>
    expect(
      screen.getByTestId("chat-stop-confirm").contains(document.activeElement),
    ).toBe(true),
  );
  await userEvent.keyboard("{Escape}");
  await expect(Promise.resolve(decision)).resolves.toBe(false);
  expect(closeBelow).not.toHaveBeenCalled();
  expect(screen.getByLabelText("下の入力")).toHaveValue("Volume 2");
});

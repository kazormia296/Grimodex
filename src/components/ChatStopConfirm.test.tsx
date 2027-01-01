// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  render,
  screen,
  fireEvent,
} from "@testing-library/react";
import "@/lib/i18n";
import { registerActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import {
  canProceedAfterChatStop,
  confirmStopActiveTurn,
  useChatStopConfirmStore,
} from "@/application/lifecycle/chatStopConfirm";
import { CHAT_STOP_CONFIRM_TRANSLATIONS } from "@/application/lifecycle/chatStopConfirmTranslations";
import { AnimatedOverlay } from "@/components/ui/animated-overlay";
import { ChatStopConfirmHost } from "./ChatStopConfirmHost";

describe("終了や切替の前の、生成中の応答の確認", () => {
  let active = true;
  const stop = vi.fn(() => {
    active = false;
  });

  beforeEach(() => {
    active = true;
    stop.mockClear();
    registerActiveTurnStopper({ isActive: () => active, stop });
  });

  afterEach(() => {
    useChatStopConfirmStore.getState().request?.answer(false);
    cleanup();
  });

  it("生成中でなければ、確認を出さずに同期で通す", () => {
    active = false;
    expect(confirmStopActiveTurn("close")).toBe(true);
    expect(useChatStopConfirmStore.getState().request).toBeNull();
  });

  it("了承すると停止してから通す", async () => {
    render(<ChatStopConfirmHost />);
    let decision!: ReturnType<typeof confirmStopActiveTurn>;
    act(() => {
      decision = confirmStopActiveTurn("close");
    });
    // 初回は確認の画面を遅延読み込みするので、負荷が高いと 1 秒を超える。
    expect(
      await screen.findByText("応答を生成中です", {}, { timeout: 5_000 }),
    ).toBeInTheDocument();
    expect(screen.getByText(/中断して終了しますか/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "中断して終了" }));
    expect(canProceedAfterChatStop(await decision)).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("断ると停止せずに取りやめる", async () => {
    render(<ChatStopConfirmHost />);
    let decision!: ReturnType<typeof confirmStopActiveTurn>;
    act(() => {
      decision = confirmStopActiveTurn("switch");
    });
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: "キャンセル" },
        { timeout: 5_000 },
      ),
    );
    await expect(Promise.resolve(decision)).resolves.toBe(false);
    expect(stop).not.toHaveBeenCalled();
  });

  it("確認中に応答が自然に終わっても、違う種類の要求は通さない", async () => {
    let first!: ReturnType<typeof confirmStopActiveTurn>;
    let same!: typeof first;
    let other!: typeof first;
    act(() => {
      first = confirmStopActiveTurn("switch");
    });
    active = false;
    act(() => {
      other = confirmStopActiveTurn("close");
      same = confirmStopActiveTurn("switch");
    });
    expect(same).toBe(first);
    await expect(Promise.resolve(other)).resolves.toBe(false);
    act(() => {
      useChatStopConfirmStore.getState().request?.answer(true);
    });
    expect(canProceedAfterChatStop(await first)).toBe(true);
    expect(stop).not.toHaveBeenCalled();
  });

  it("確認中の同じ種類は同じ答えを待ち、違う種類は取りやめる", async () => {
    let first!: ReturnType<typeof confirmStopActiveTurn>;
    let same!: typeof first;
    let other!: typeof first;
    act(() => {
      first = confirmStopActiveTurn("switch");
      same = confirmStopActiveTurn("switch");
      other = confirmStopActiveTurn("close");
    });
    expect(same).toBe(first);
    await expect(Promise.resolve(other)).resolves.toBe(false);
    act(() => {
      useChatStopConfirmStore.getState().request?.answer(true);
    });
    expect(canProceedAfterChatStop(await first)).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("復元の確認は、応答が残らないことを伝える", async () => {
    render(<ChatStopConfirmHost />);
    let decision!: ReturnType<typeof confirmStopActiveTurn>;
    act(() => {
      decision = confirmStopActiveTurn("restore", "workspace_switch");
    });
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: "中断して復元" },
        { timeout: 5_000 },
      ),
    );
    expect(canProceedAfterChatStop(await decision)).toBe(true);
    expect(stop).toHaveBeenCalledExactlyOnceWith("workspace_switch");
    expect(CHAT_STOP_CONFIRM_TRANSLATIONS.ja.chatStop.restoreDescription).toBe(
      "中断して復元しますか？復元後の作品には、この応答は残りません。",
    );
    expect(CHAT_STOP_CONFIRM_TRANSLATIONS.en.chatStop.restoreDescription).toBe(
      "Stop it and restore? This response will not be in the restored project.",
    );
  });

  it("Escape は確認だけを閉じ、下の窓へ届かない", async () => {
    const closeBelow = vi.fn();
    render(
      <>
        <AnimatedOverlay open onClose={closeBelow}>
          <button type="button">下の窓</button>
        </AnimatedOverlay>
        <ChatStopConfirmHost />
      </>,
    );
    let decision!: ReturnType<typeof confirmStopActiveTurn>;
    act(() => {
      decision = confirmStopActiveTurn("switch");
    });
    const dialog = await screen.findByTestId(
      "chat-stop-confirm",
      {},
      { timeout: 5_000 },
    );
    fireEvent.keyDown(dialog, { key: "Escape" });
    await expect(Promise.resolve(decision)).resolves.toBe(false);
    expect(closeBelow).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });
});

// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { useRef } from "react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import {
  act,
  render,
  screen,
  cleanup,
  fireEvent,
} from "@testing-library/react";
import { InlineAIToolbar } from "./InlineAIToolbar";
import { useInlineAiStore } from "./inlineAiStore";
import type { InlineAiStatus } from "./inlineAiTypes";
import i18next from "@/lib/i18n";
import {
  PROFILE_EGRESS_AI_STOP_TRANSLATIONS,
  ensureProfileEgressAiStopTranslations,
} from "@/features/profile-egress/profileEgressAiStopText";

// happy-dom は getBoundingClientRect を実寸で返さない (幾何は browser test で gate)。
// ここでは可視性/owner ゲート/error 出口/キーバインドのロジックだけを検証する。

function Harness({
  editor,
  isOwner = true,
  onAccept = () => {},
  onReject = () => {},
  onRetry = () => {},
  onDefer,
  applying,
}: {
  editor?: Editor;
  isOwner?: boolean;
  onAccept?: () => void;
  onReject?: () => void;
  onRetry?: () => void;
  onDefer?: () => void;
  applying?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <>
      <div ref={ref} data-testid="anchor" />
      <InlineAIToolbar
        editor={editor}
        onAccept={onAccept}
        onReject={onReject}
        onRetry={onRetry}
        {...{ onDefer, applying }}
        anchorRef={ref}
        isOwner={isOwner}
      />
    </>
  );
}

function setStatus(status: InlineAiStatus): void {
  useInlineAiStore.setState({ status });
}

beforeEach(async () => {
  useInlineAiStore.getState().reset();
  await i18next.changeLanguage("ja");
});
afterEach(async () => {
  cleanup();
  useInlineAiStore.getState().reset();
  await i18next.changeLanguage("ja");
});

describe("InlineAIToolbar visibility", () => {
  it("stagingId のある差分だけに『あとで』を出し、反映中と成否不明の間は無効にする", () => {
    const onDefer = vi.fn();
    const later = () => screen.queryByRole("button", { name: "あとで" });
    setStatus("diffShown");
    const { rerender } = render(<Harness onDefer={onDefer} />);
    expect(later()).toBeNull();

    act(() => useInlineAiStore.setState({ stagingId: "ps1" }));
    expect(later()).toBeEnabled();
    fireEvent.click(later()!);
    expect(onDefer).toHaveBeenCalledOnce();

    rerender(<Harness onDefer={onDefer} applying />);
    expect(later()).toBeDisabled();
    rerender(<Harness onDefer={onDefer} />);
    act(() => useInlineAiStore.setState({ stagedProseUncertain: true }));
    expect(later()).toBeDisabled();

    for (const status of ["generating", "error", "idle"] as const) {
      act(() => setStatus(status));
      expect(later()).toBeNull();
    }
  });
  it("renders nothing when idle", () => {
    setStatus("idle");
    render(<Harness />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("renders nothing for a non-owner editor even when pending", () => {
    setStatus("diffShown");
    render(<Harness isOwner={false} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("announces status transitions via an explicit aria-live region", () => {
    setStatus("generating");
    render(<Harness isOwner />);
    expect(screen.getByRole("status")).toHaveAttribute("aria-live", "polite");
  });

  it.each([
    ["ja", "反映", "破棄", "再試行"],
    ["en", "Accept", "Reject", "Retry"],
  ] as const)(
    "renders localized action labels and invokes callbacks (%s)",
    async (language, acceptLabel, rejectLabel, retryLabel) => {
      const onAccept = vi.fn();
      const onReject = vi.fn();
      const onRetry = vi.fn();
      await i18next.changeLanguage(language);
      setStatus("diffShown");
      render(
        <Harness
          isOwner
          onAccept={onAccept}
          onReject={onReject}
          onRetry={onRetry}
        />,
      );

      const accept = screen.getByRole("button", {
        name: new RegExp(acceptLabel),
      });
      const reject = screen.getByRole("button", {
        name: new RegExp(rejectLabel),
      });
      const retry = screen.getByRole("button", {
        name: new RegExp(retryLabel),
      });
      expect(accept).toHaveTextContent(acceptLabel);
      expect(reject).toHaveTextContent(rejectLabel);
      expect(retry).toHaveTextContent(retryLabel);

      fireEvent.click(accept);
      fireEvent.click(reject);
      fireEvent.click(retry);

      expect(onAccept).toHaveBeenCalledTimes(1);
      expect(onReject).toHaveBeenCalledTimes(1);
      expect(onRetry).toHaveBeenCalledTimes(1);
    },
  );

  it("renders the Japanese action labels when diffShown for the owner", () => {
    setStatus("diffShown");
    render(<Harness isOwner />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.getByRole("button", { name: /反映/ })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /破棄/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /再試行/ })).toBeTruthy();
  });

  it("disables Accept (and hides Retry) while generating", () => {
    setStatus("generating");
    render(<Harness isOwner />);
    expect(screen.getByRole("button", { name: /反映/ })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /再試行/ })).toBeNull();
  });

  it("error state: keeps the toolbar with disabled Accept and a Retry exit", () => {
    setStatus("error");
    render(<Harness isOwner />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.getByRole("button", { name: /反映/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /破棄/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /再試行/ })).toBeTruthy();
  });
});

describe("InlineAIToolbar profile activation terminal (DA-2 D-10 (a))", () => {
  it("keeps the fixed failure text until the reason strings are registered, then shows the reason", () => {
    useInlineAiStore.setState({
      status: "error",
      error: "D2A_EGRESS_DENIED: profile-activation-stopped",
    });
    const { unmount } = render(<Harness isOwner />);
    expect(screen.getByRole("status").textContent).toContain(
      i18next.t("inlineAi.generateFailed"),
    );
    expect(screen.getByRole("status").textContent).not.toContain(
      "D2A_EGRESS_DENIED",
    );
    unmount();
    ensureProfileEgressAiStopTranslations();
    render(<Harness isOwner />);
    expect(screen.getByRole("status").textContent).toContain(
      PROFILE_EGRESS_AI_STOP_TRANSLATIONS.ja.stopped,
    );
  });

  it("keeps the fixed failure text for any other error", () => {
    ensureProfileEgressAiStopTranslations();
    useInlineAiStore.setState({
      status: "error",
      error: "provider failed",
      errorKind: null,
    });
    render(<Harness isOwner />);
    expect(screen.getByRole("status").textContent).toContain(
      i18next.t("inlineAi.generateFailed"),
    );
  });

  it("shows the AI-visibility text for the send-time check stop", () => {
    useInlineAiStore.setState({
      status: "error",
      error: i18next.t("aiVisibility.unconfirmed"),
      errorKind: "ai-visibility-unconfirmed",
    });
    render(<Harness isOwner />);
    const text = screen.getByRole("status").textContent ?? "";
    expect(text).toContain(i18next.t("aiVisibility.unconfirmed"));
    expect(text).not.toContain(i18next.t("inlineAi.generateFailed"));
  });
});

describe("専用の本文提案のキー", () => {
  let editor: Editor;
  const onAccept = vi.fn();
  const onReject = vi.fn();
  beforeEach(() => {
    onAccept.mockClear();
    onReject.mockClear();
    editor = new Editor({ extensions: [StarterKit] });
    document.body.append(editor.view.dom);
    useInlineAiStore.setState({
      status: "diffShown",
      activeEditor: editor,
      sessionId: "session",
      projectionKey: "projection",
      stagingId: "p",
    });
  });
  afterEach(() => editor.destroy());

  function show() {
    render(<Harness {...{ editor, onAccept, onReject }} />);
    editor.view.dom.focus();
    expect(document.activeElement).toBe(editor.view.dom);
    return screen.getByRole("button", { name: /^反映/ });
  }

  it.each([
    ["p", { stagingId: "q" }],
    ["p", { sessionId: "next" }],
    ["p", { projectionKey: "other" }],
    ["p", { activeEditor: null }],
    ["p", { status: "generating" }],
    ["p", { stagingId: null }],
    [null, { stagingId: "q" }],
  ] as const)(
    "差分の切替中は旧 listener が操作しない: %s → %j",
    (stagingId, next) => {
      useInlineAiStore.setState({ stagingId });
      show();
      act(() => {
        useInlineAiStore.setState(next);
        fireEvent.keyDown(editor.view.dom, { key: "Tab" });
        fireEvent.keyDown(editor.view.dom, { key: "Escape" });
      });
      expect(onAccept).not.toHaveBeenCalled();
      expect(onReject).not.toHaveBeenCalled();
    },
  );

  it("本文と toolbar に入力先が分かれたキーは奪わない", () => {
    const button = show();
    expect(fireEvent.keyDown(button, { key: "Escape" })).toBe(true);
    button.focus();
    expect(fireEvent.keyDown(editor.view.dom, { key: "Tab" })).toBe(true);
    expect(onAccept).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });

  it("view を確認できない間は toolbar の Escape も使わない", () => {
    const button = show();
    button.focus();
    const view = vi.spyOn(editor, "view", "get").mockImplementation(() => {
      throw new Error("view not mounted");
    });
    try {
      expect(fireEvent.keyDown(button, { key: "Escape" })).toBe(true);
      expect(onReject).not.toHaveBeenCalled();
    } finally {
      view.mockRestore();
    }
  });

  it("修飾・リピート・処理済み・確認画面・破棄済みのキーを使わない", () => {
    const button = show();
    button.focus();
    for (const flag of ["altKey", "ctrlKey", "metaKey", "shiftKey", "repeat"]) {
      expect(fireEvent.keyDown(button, { key: "Escape", [flag]: true })).toBe(
        true,
      );
    }
    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    event.preventDefault();
    fireEvent(button, event);
    button.setAttribute("data-blocking-confirm", "app-close");
    expect(fireEvent.keyDown(button, { key: "Escape" })).toBe(true);
    button.removeAttribute("data-blocking-confirm");
    editor.destroy();
    expect(fireEvent.keyDown(button, { key: "Escape" })).toBe(true);
    expect(onReject).not.toHaveBeenCalled();
  });
});

describe("InlineAIToolbar keybindings", () => {
  it("ボタンにフォーカスがある間は Tab と Shift+Tab を奪わず、Esc は破棄する", () => {
    const onAccept = vi.fn();
    const onReject = vi.fn();
    setStatus("diffShown");
    render(<Harness onAccept={onAccept} onReject={onReject} />);
    const reject = screen.getByRole("button", { name: /^破棄/ });
    reject.focus();
    expect(reject).toHaveFocus();
    for (const shiftKey of [false, true]) {
      expect(fireEvent.keyDown(reject, { key: "Tab", shiftKey })).toBe(true);
    }
    expect(onAccept).not.toHaveBeenCalled();
    fireEvent.keyDown(reject, { key: "Escape" });
    expect(onReject).toHaveBeenCalledOnce();
  });
  it("Tab accepts only while diffShown", () => {
    const onAccept = vi.fn();
    setStatus("diffShown");
    render(<Harness isOwner onAccept={onAccept} />);
    fireEvent.keyDown(window, { key: "Tab" });
    expect(onAccept).toHaveBeenCalledTimes(1);
  });

  it("Tab does not accept while generating", () => {
    const onAccept = vi.fn();
    setStatus("generating");
    render(<Harness isOwner onAccept={onAccept} />);
    fireEvent.keyDown(window, { key: "Tab" });
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("Esc rejects/dismisses in any pending state", () => {
    const onReject = vi.fn();
    setStatus("error");
    render(<Harness isOwner onReject={onReject} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onReject).toHaveBeenCalledTimes(1);
  });
});

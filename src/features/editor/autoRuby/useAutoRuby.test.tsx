// @vitest-environment happy-dom
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { useCodexStore } from "@/features/codex/codexStore";
import { getEditorExtensions } from "@/features/editor/extensions";
import { useSettingsStore } from "@/features/settings/settingsStore";

interface ToastOptions {
  description: string | ReactElement;
  action?: { onClick: () => void };
  cancel: { onClick: () => void };
}
const toastShow = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({
  toast: Object.assign(toastShow, { dismiss: vi.fn(), error: vi.fn() }),
}));

import { useAutoRuby } from "./useAutoRuby";

const target = (aliases: string[], readings: string | null = null) => ({
  id: "k",
  name: "霧島",
  type: "character",
  aliases: JSON.stringify(aliases),
  excludedAliases: null,
  readings,
});
const settingsSet = useSettingsStore.getState().set;
const register = useCodexStore.getState().registerRubyReading;
const SETTING = "editor.autoRuby";

describe("useAutoRuby", () => {
  let editor: Editor;
  const registerRubyReading = vi.fn();

  const setSettings = (values: Record<string, string>) =>
    act(() =>
      useSettingsStore.setState((s) => ({ cache: { ...s.cache, ...values } })),
    );
  const setTargets = (targets: unknown[]) =>
    useCodexStore.setState({ completionTargets: targets } as never);
  const type = (text: string) => {
    editor.view.dispatch(editor.state.tr.insertText(text));
    vi.advanceTimersByTime(100);
  };
  const ruby = () => {
    const node = editor.state.doc.firstChild?.firstChild;
    return node?.type.name === "ruby" ? node.attrs.annotation : null;
  };
  const shown = () => toastShow.mock.lastCall?.[1] as ToastOptions;

  beforeEach(() => {
    vi.useFakeTimers();
    toastShow.mockClear();
    vi.mocked(toast.dismiss).mockClear();
    registerRubyReading.mockReset().mockResolvedValue(true);
    editor = new Editor({
      extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
      content: "<p></p>",
    });
    setTargets([target([], '{"霧島":["きりしま"]}')]);
    useCodexStore.setState({ registerRubyReading } as never);
    useSettingsStore.setState({
      set: (key: string, value: string) =>
        useSettingsStore.setState((s) => ({
          cache: { ...s.cache, [key]: value },
        })),
    });
    setSettings({ [SETTING]: "true", "editor.autoRubyDeclinedReadings": "[]" });
  });
  afterEach(() => {
    cleanup();
    editor.destroy();
    useSettingsStore.setState({ set: settingsSet });
    useCodexStore.setState({ registerRubyReading: register });
    vi.useRealTimers();
  });

  it("設定が既定の OFF なら付けず、ON にするとその場から付ける", () => {
    setSettings({ [SETTING]: "false" });
    renderHook(() => useAutoRuby(editor, "s1", true));
    type("霧島は");
    expect(ruby()).toBeNull();
    editor.commands.setContent("<p></p>");
    setSettings({ [SETTING]: "true" });
    type("霧島は");
    expect(ruby()).toBe("きりしま");
  });

  it("場面でない文書では付けない", () => {
    renderHook(() => useAutoRuby(editor, null, true));
    type("霧島は");
    expect(ruby()).toBeNull();
  });

  it("かなの別名を「登録する」と、読みを登録してその名前に付ける", async () => {
    setTargets([target(["キリシマ"])]);
    renderHook(() => useAutoRuby(editor, "s1", true));
    type("霧島は笑った。");
    expect(ruby()).toBeNull();
    await act(async () => shown().action!.onClick());
    expect(registerRubyReading).toHaveBeenCalledWith("k", "霧島", "きりしま");
    expect(ruby()).toBe("きりしま");
  });

  it.each(["別の場面", "ノート", "設定OFF"])(
    "%s に移ると質問を閉じ、古い返事を受け付けない",
    async (next) => {
      setTargets([target(["きりしま"])]);
      const hook = renderHook<void, string | null>(
        (id) => useAutoRuby(editor, id, true),
        { initialProps: "s1" },
      );
      type("霧島は");
      const answer = shown().action!;
      if (next === "設定OFF") setSettings({ [SETTING]: "false" });
      else hook.rerender(next === "ノート" ? null : "s2");
      expect.soft(toast.dismiss).toHaveBeenCalledWith("auto-ruby-reading");
      await act(async () => answer.onClick());
      expect(ruby()).toBeNull();
      expect(registerRubyReading).not.toHaveBeenCalled();
    },
  );

  it("読みの登録中に場面を移ったら、登録後に付けない", async () => {
    setTargets([target(["きりしま"])]);
    const hook = renderHook((id: string) => useAutoRuby(editor, id, true), {
      initialProps: "s1",
    });
    type("霧島は");
    shown().action!.onClick();
    hook.rerender("s2");
    await act(async () => {});
    expect(ruby()).toBeNull();
  });

  it("登録できなかった時は、付けない", async () => {
    registerRubyReading.mockResolvedValue(false);
    setTargets([target(["きりしま"])]);
    renderHook(() => useAutoRuby(editor, "s1", true));
    type("霧島は");
    await act(async () => shown().action!.onClick());
    expect(ruby()).toBeNull();
  });

  it("「使わない」を覚え、別の場面でも聞かない。答えなければ別の場面で聞く", () => {
    setTargets([target(["きりしま"])]);
    const hook = renderHook(({ id }) => useAutoRuby(editor, id, true), {
      initialProps: { id: "s1" },
    });
    const enter = (id: string) => {
      hook.rerender({ id });
      editor.commands.setContent("<p></p>");
      type("霧島は");
    };
    type("霧島は");
    expect(toastShow).toHaveBeenCalledTimes(1);
    enter("s2");
    expect(toastShow).toHaveBeenCalledTimes(2);
    shown().cancel.onClick();
    enter("s3");
    expect(toastShow).toHaveBeenCalledTimes(2);
  });

  it("かなの別名が複数なら、選んだものを使う", async () => {
    setTargets([target(["きりしま", "むとう"])]);
    renderHook(() => useAutoRuby(editor, "s1", true));
    type("霧島は");
    expect(shown().action).toBeUndefined();
    const view = render(shown().description as ReactElement);
    await act(async () => view.getByText("むとう").click());
    expect(ruby()).toBe("むとう");
  });
});

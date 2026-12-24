// @vitest-environment happy-dom
import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useEditorSessionStore } from "./editorSessionStore";
import { useRequestedEditorFocus } from "./useRequestedEditorFocus";

function Harness({ ready, focus }: { ready: boolean; focus: () => void }) {
  useRequestedEditorFocus({ groupIndex: 1, ready, focus });
  return null;
}

describe("useRequestedEditorFocus", () => {
  beforeEach(() => {
    useEditorSessionStore.getState().resetForProject();
  });

  it("fulfills a request that existed before an already-loaded pane mounted", async () => {
    const focus = vi.fn();
    useEditorSessionStore.getState().requestEditorFocus(1);

    render(<Harness ready focus={focus} />);

    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
    expect(focus).toHaveBeenCalledOnce();
    expect(useEditorSessionStore.getState().focusRequests[1]).toBe(false);
  });

  it("waits for loading to finish without dropping the request", async () => {
    const focus = vi.fn();
    useEditorSessionStore.getState().requestEditorFocus(1);
    const { rerender } = render(<Harness ready={false} focus={focus} />);

    expect(useEditorSessionStore.getState().focusRequests[1]).toBe(true);
    rerender(<Harness ready focus={focus} />);

    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
    expect(focus).toHaveBeenCalledOnce();
    expect(useEditorSessionStore.getState().focusRequests[1]).toBe(false);
  });

  it("別の入力欄で受けた要求は、その欄を離れても再適用しない", async () => {
    const focus = vi.fn();
    const { getByRole } = render(
      <>
        <Harness ready focus={focus} />
        <input />
      </>,
    );
    const input = getByRole("textbox");
    input.focus();
    useEditorSessionStore.getState().requestEditorFocus(1);
    input.blur();
    await new Promise(requestAnimationFrame);
    expect(focus).not.toHaveBeenCalled();
    expect(useEditorSessionStore.getState().focusRequests[1]).toBe(false);
  });

  it("要求を受けた後、描画前に textarea に移った場合も焦点を奪わない", async () => {
    const focus = vi.fn();
    const { getByRole } = render(
      <>
        <Harness ready focus={focus} />
        <textarea />
      </>,
    );
    useEditorSessionStore.getState().requestEditorFocus(1);
    getByRole("textbox").focus();
    await new Promise(requestAnimationFrame);
    expect(focus).not.toHaveBeenCalled();
    expect(useEditorSessionStore.getState().focusRequests[1]).toBe(false);
  });

  it("描画前に他方の本文で取り消した要求では移動しない", async () => {
    const focus = vi.fn();
    render(<Harness ready focus={focus} />);
    const session = useEditorSessionStore.getState();
    session.requestEditorFocus(1);
    session.consumeEditorFocusRequest(1);
    await new Promise(requestAnimationFrame);
    expect(focus).not.toHaveBeenCalled();
  });

  it("reacts to a request made after the pane is ready", async () => {
    const focus = vi.fn();
    render(<Harness ready focus={focus} />);

    useEditorSessionStore.getState().requestEditorFocus(1);

    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
    expect(focus).toHaveBeenCalledOnce();
  });
  it("読み込みの前後で失われず、一度受けた要求は二度使わない", async () => {
    const focus = vi.fn();
    const frame = () => new Promise(requestAnimationFrame);
    const { rerender } = render(<Harness ready={false} focus={focus} />);
    useEditorSessionStore.getState().requestEditorFocus(1);
    rerender(<Harness ready focus={focus} />);
    await frame();
    expect(focus).toHaveBeenCalledOnce();

    rerender(<Harness ready={false} focus={focus} />);
    rerender(<Harness ready focus={focus} />);
    await frame();
    render(<Harness ready focus={focus} />);
    await frame();
    expect(focus).toHaveBeenCalledOnce();
  });
});

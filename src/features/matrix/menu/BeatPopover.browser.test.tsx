import { act, fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { expect, it, vi } from "vitest";
import { shouldVetoBeforeUnload } from "@/application/bootstrap/closeUnload";
import { createCloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import {
  collectQuiescenceParticipantRecovery,
  getQuiescenceParticipantRegistryRevision as revision,
} from "@/application/lifecycle/quiescenceParticipants";
import { isInlineAiBlockingLeave } from "@/features/editor/inlineAi/pendingGuard";
import { hasUnresolvedEditorChanges } from "@/lib/editorQuiescence";
import { getBeatDraft } from "../beatDraft";
import { BeatPopover } from "./BeatPopover";

// W2d は未開通。メニューを経ず、同じ欄を再表示する役をここで代行する。
function open(
  field = "header",
  initialText = "",
  save = vi.fn(async (_text: string) => {}),
) {
  const close = vi.fn(() => view.unmount());
  const view = render(
    <BeatPopover
      field={field}
      anchorX={10}
      anchorY={10}
      initialText={initialText}
      onConfirm={save}
      onClose={close}
    />,
  );
  const input = screen.getByRole("textbox");
  const key = (key: string, isComposing = false) =>
    fireEvent.keyDown(input, { key, isComposing });
  return { input, key, save, close, unmount: view.unmount };
}

function pending() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const wait = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  const save = vi.fn(async (_text: string) => {}).mockReturnValueOnce(wait);
  return { save, resolve, reject };
}

async function check(blocked: boolean) {
  expect(isInlineAiBlockingLeave()).toBe(false);
  expect(hasUnresolvedEditorChanges()).toBe(false);
  expect(shouldVetoBeforeUnload(true, null)).toBe(blocked);
  expect(collectQuiescenceParticipantRecovery()).toEqual([]);
  const lease = acquireQuiescenceLease("workspace-open");
  try {
    if (blocked) {
      await expect(flushStrictQuiescence()).rejects.toMatchObject({
        failures: [{ stage: "participants" }],
      });
    } else {
      await expect(flushStrictQuiescence()).resolves.toBeUndefined();
    }
  } finally {
    lease.release();
  }
}

it.each(["", "@候補 "])(
  "開閉と移動キーだけでは稿を作らない: %s",
  async (text) => {
    const before = revision();
    const view = open("cell", text);
    expect(getBeatDraft("cell")).toBeUndefined();
    view.key("ArrowLeft");
    await check(false);
    fireEvent.mouseDown(document.body);
    expect(view.close).toHaveBeenCalledOnce();
    expect(view.save).not.toHaveBeenCalled();
    expect(revision()).toBe(before);
    await check(false);
  },
);

it.each(["a", "Backspace", "Delete", "paste", "cut", "drop", "beforeinput"])(
  "%s の時点で値の変化を待たずに保護する",
  async (type) => {
    const view = open();
    if (["a", "Backspace", "Delete"].includes(type)) view.key(type);
    else fireEvent(view.input, new Event(type, { bubbles: true }));
    expect(shouldVetoBeforeUnload(true, null)).toBe(true);
    await check(true);
    view.key("Escape");
    await check(false);
  },
);

it("外押し・別欄・離脱をまたいで元の稿を出し、最後の取消まで保護する", async () => {
  const first = open("cell", "@候補 ");
  await act(() => userEvent.keyboard("abc"));
  await check(true);
  const id = getBeatDraft("cell")?.id;
  expect(id).toBeTruthy();
  fireEvent.mouseDown(document.body);
  expect(first.save).not.toHaveBeenCalled();
  expect(first.close).toHaveBeenCalledOnce();
  await check(true);
  const back = open("cell", "@変更 ");
  expect(back.input).toHaveValue("@候補 abc");
  expect(getBeatDraft("cell")?.id).toBe(id);
  back.unmount();
  const other = open();
  expect(other.input).toHaveValue("");
  fireEvent.change(other.input, { target: { value: "別稿" } });
  expect(getBeatDraft("header")?.id).not.toBe(id);
  other.unmount();
  const again = open("cell");
  expect(getBeatDraft("cell")?.id).toBe(id);
  expect(again.input).toHaveValue("@候補 abc");
  again.key("Escape");
  await check(true);
  const last = open();
  expect(last.input).toHaveValue("別稿");
  last.key("Escape");
  await check(false);
});

it("変換中の確定と取消は IME に渡し、変換終了後の Escape で解放する", async () => {
  const view = open("cell", "@候補 ");
  fireEvent.compositionStart(view.input);
  await check(true);
  for (const key of ["Enter", "Escape"]) {
    expect(view.key(key, true)).toBe(true);
    expect(view.key(key)).toBe(true);
  }
  expect(view.save).not.toHaveBeenCalled();
  expect(view.close).not.toHaveBeenCalled();
  fireEvent.compositionEnd(view.input);
  await check(true);
  view.key("Escape");
  await check(false);
});

it("候補の確定も一度だけ発行し、離脱中に失敗しても同じ稿を再試行できる", async () => {
  const write = pending();
  const view = open("cell", "@候補 ", write.save);
  view.key("Enter");
  view.key("Enter");
  expect(write.save).toHaveBeenCalledExactlyOnceWith("@候補");
  const id = getBeatDraft("cell")?.id;
  view.key("Escape");
  await check(true);
  view.unmount();
  await act(async () => write.reject(new Error("failed")));
  await check(true);
  const back = open("cell", "", write.save);
  expect(back.input).toHaveValue("@候補 ");
  expect(getBeatDraft("cell")?.id).toBe(id);
  await act(async () => {
    back.key("Enter");
  });
  expect(write.save).toHaveBeenNthCalledWith(2, "@候補");
  expect(back.close).toHaveBeenCalledOnce();
  await check(false);
});

it("保存中に再編集して Escape なら未発行分だけ取り消す", async () => {
  const write = pending();
  const view = open("header", "", write.save);
  await act(() => userEvent.keyboard("first{Enter}later{Escape}"));
  expect(write.save).toHaveBeenCalledExactlyOnceWith("first");
  expect(view.close).toHaveBeenCalledOnce();
  await check(true);
  await act(async () => write.reject(new Error("failed")));
  const back = open();
  expect(back.input).toHaveValue("first");
  await check(true);
  back.key("Escape");
  await check(false);
});

it("先の保存成功で、再表示してから打ち直した同じ値を消さない", async () => {
  const write = pending();
  const view = open("header", "", write.save);
  fireEvent.change(view.input, { target: { value: "abc" } });
  view.key("Enter");
  view.unmount();
  const back = open();
  expect(back.input).toHaveValue("abc");
  await act(() => userEvent.keyboard("d{Backspace}"));
  await act(async () => write.resolve());
  expect(write.save).toHaveBeenCalledOnce();
  expect(view.close).not.toHaveBeenCalled();
  expect(back.close).not.toHaveBeenCalled();
  expect(back.input).toHaveValue("abc");
  await check(true);
  back.key("Escape");
  await check(false);
});

it("保存した後に打った分と別の欄を、それぞれの成功まで残す", async () => {
  const other = open("cell");
  fireEvent.change(other.input, { target: { value: "other" } });
  other.unmount();
  const write = pending();
  const view = open("header", "", write.save);
  await act(() => userEvent.keyboard("abc{Enter}d"));
  await act(async () => write.resolve());
  expect(view.input).toHaveValue("abcd");
  expect(view.close).not.toHaveBeenCalled();
  await act(() => userEvent.keyboard("{Enter}"));
  expect(write.save.mock.calls).toEqual([["abc"], ["abcd"]]);
  expect(view.close).toHaveBeenCalledOnce();
  await check(true);
  const back = open("cell");
  await act(() => userEvent.keyboard("{Enter}"));
  expect(back.save).toHaveBeenCalledExactlyOnceWith("other");
  await check(false);
});

it("終了の明示破棄は当該 close だけに使い、再読込には使わない", async () => {
  const view = open();
  view.key("a");
  const close = vi.fn(async () => {});
  const onFailure = vi.fn();
  const controller = createCloseQuiescenceController({
    hasImmediateVeto: () => false,
    flush: flushStrictQuiescence,
    close,
    onFailure,
    confirmClose: () => true,
  });
  try {
    controller.handleCloseRequest({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
    expect(close).not.toHaveBeenCalled();
    controller.discardAndClose();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(shouldVetoBeforeUnload(true, controller)).toBe(true);
    controller.handleCloseRequest({ preventDefault: vi.fn() });
    expect(shouldVetoBeforeUnload(false, controller)).toBe(true);
    expect(shouldVetoBeforeUnload(true, controller)).toBe(false);
    expect(shouldVetoBeforeUnload(true, controller)).toBe(true);
  } finally {
    controller.cancel();
  }
  view.key("Escape");
  await check(false);
});

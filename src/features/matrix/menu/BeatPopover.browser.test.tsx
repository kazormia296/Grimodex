import { act, fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { expect, it, vi } from "vitest";
import { hasUnresolvedMatrixBeatDrafts } from "@/lib/editorQuiescence";
import { getBeatDraft } from "../beatDraft";
import { BeatPopover } from "./BeatPopover";

// 本体の窓では両メニューから開けるが、ここではメニューを経ずに同じ欄を再表示する。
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
  const key = (key: string, options: KeyboardEventInit = {}) =>
    fireEvent.keyDown(input, { key, ...options });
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

it.each(["", "@候補 "])(
  "開閉・移動・選択・コピーでは稿を作らない: %s",
  (text) => {
    const view = open("cell", text);
    expect(getBeatDraft("cell")).toBeUndefined();
    view.key("ArrowLeft");
    view.key("Insert");
    view.key("Insert", { ctrlKey: true });
    view.key("Shift", { shiftKey: true });
    view.key("Control", { ctrlKey: true });
    view.key("AltGraph", { ctrlKey: true, altKey: true });
    view.key("a", { ctrlKey: true });
    view.key("c", { ctrlKey: true });
    expect(getBeatDraft("cell")).toBeUndefined();
    fireEvent.mouseDown(document.body);
    expect(view.close).toHaveBeenCalledOnce();
    expect(view.save).not.toHaveBeenCalled();
    expect(getBeatDraft("cell")).toBeUndefined();
  },
);

it.each([
  { key: "Process", keyCode: 229 },
  { key: "Unidentified", keyCode: 229 },
  { key: "Process" },
  { key: "€", ctrlKey: true, altKey: true },
  { key: "𝄞" },
  { key: "𝄞", ctrlKey: true, altKey: true },
  { key: "Insert", shiftKey: true },
  { key: "a" },
  { key: "Backspace" },
  { key: "Delete" },
  { key: "v", ctrlKey: true },
])("最初の keydown だけで同期に印を付ける: %j", (event) => {
  const view = open("cell", "@候補 ");
  expect(getBeatDraft("cell")).toBeUndefined();
  fireEvent.keyDown(view.input, event);
  expect(getBeatDraft("cell")?.text).toBe("@候補 ");
  view.key("Escape");
  expect(getBeatDraft("cell")).toBeUndefined();
});

it.each(["paste", "cut", "drop", "beforeinput"])(
  "%s で値の変化を待たずに印を付ける",
  (type) => {
    const view = open();
    fireEvent(view.input, new Event(type, { bubbles: true }));
    expect(getBeatDraft("header")?.text).toBe("");
    view.key("Escape");
    expect(getBeatDraft("header")).toBeUndefined();
  },
);

it.each(["Escape", "外側の mousedown"])(
  "%s で保存せず稿を解放し、開き直しても元の入力を出さない",
  async (action) => {
    const view = open(action, "@候補 ");
    await act(() => userEvent.keyboard("abc"));
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
    if (action === "Escape") view.key("Escape");
    else fireEvent.mouseDown(document.body);
    expect(view.save).not.toHaveBeenCalled();
    expect(view.close).toHaveBeenCalledOnce();
    expect(view.input).not.toBeInTheDocument();
    expect(getBeatDraft(action)).toBeUndefined();
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
    const back = open(action, "@変更 ");
    expect(back.input).toHaveValue("@変更 ");
    back.key("Escape");
  },
);

it("空の Enter は未入力なら閉じ、入力後に全消去した場合は閉じない", () => {
  const empty = open();
  empty.key("Enter");
  expect(empty.close).toHaveBeenCalledOnce();
  expect(empty.save).not.toHaveBeenCalled();
  const edited = open();
  fireEvent.change(edited.input, { target: { value: "a" } });
  fireEvent.change(edited.input, { target: { value: "" } });
  edited.key("Enter");
  expect(edited.close).not.toHaveBeenCalled();
  expect(edited.save).not.toHaveBeenCalled();
  expect(getBeatDraft("header")?.text).toBe("");
  edited.key("Escape");
});

it("変換中の確定と取消は IME に渡し、変換終了後の Escape で解放する", () => {
  const view = open("cell", "@候補 ");
  fireEvent.compositionStart(view.input);
  expect(getBeatDraft("cell")?.text).toBe("@候補 ");
  for (const key of ["Enter", "Escape"]) {
    expect(view.key(key, { isComposing: true })).toBe(true);
    expect(view.key(key)).toBe(true);
  }
  fireEvent.compositionEnd(view.input);
  for (const key of ["Enter", "Escape"]) {
    expect(view.key(key, { keyCode: 229 })).toBe(true);
    expect(view.key(key, { isComposing: true })).toBe(true);
  }
  expect(view.save).not.toHaveBeenCalled();
  expect(view.close).not.toHaveBeenCalled();
  expect(getBeatDraft("cell")).toBeDefined();
  view.key("Escape");
  expect(getBeatDraft("cell")).toBeUndefined();
});

it("候補の確定も一度だけ発行し、離脱中に失敗しても同じ稿を再試行できる", async () => {
  const write = pending();
  const view = open("cell", "@候補 ", write.save);
  view.key("Enter");
  view.key("Enter");
  expect(write.save).toHaveBeenCalledExactlyOnceWith("@候補");
  const id = getBeatDraft("cell")?.id;
  expect(id).toBeTruthy();
  view.key("Escape");
  expect(view.close).not.toHaveBeenCalled();
  view.unmount();
  await act(async () => write.reject(new Error("failed")));
  const back = open("cell", "", write.save);
  expect(back.input).toHaveValue("@候補 ");
  expect(getBeatDraft("cell")?.id).toBe(id);
  await act(async () => {
    back.key("Enter");
  });
  expect(write.save).toHaveBeenNthCalledWith(2, "@候補");
  expect(back.close).toHaveBeenCalledOnce();
  expect(getBeatDraft("cell")).toBeUndefined();
});

it.each(["外クリック", "欄外 Escape"])(
  "保存中の%sで欄だけを閉じ、成功後に稿を解放する",
  async (action) => {
    const write = pending();
    const view = open(action, "", write.save);
    await act(() => userEvent.keyboard("first{Enter}"));
    if (action === "外クリック") fireEvent.mouseDown(document.body);
    else fireEvent.keyDown(document.body, { key: "Escape" });
    expect.soft(view.close).toHaveBeenCalledOnce();
    expect.soft(view.input).not.toBeInTheDocument();
    expect(getBeatDraft(action)?.text).toBe("first");
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
    await act(async () => write.resolve());
    expect(write.save).toHaveBeenCalledExactlyOnceWith("first");
    expect(view.close).toHaveBeenCalledOnce();
    expect(getBeatDraft(action)).toBeUndefined();
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
  },
);

it("保存中の追記後に画面を外すと発行した稿に戻り、成功後に旗が下りる", async () => {
  const write = pending();
  const view = open("header", "", write.save);
  await act(() => userEvent.keyboard("first{Enter}later"));
  expect(view.input).toHaveValue("firstlater");
  view.unmount();
  expect.soft(getBeatDraft("header")?.text).toBe("first");
  await act(async () => write.resolve());
  expect(write.save).toHaveBeenCalledExactlyOnceWith("first");
  expect.soft(getBeatDraft("header")).toBeUndefined();
  expect.soft(hasUnresolvedMatrixBeatDrafts()).toBe(false);
  const back = open();
  expect.soft(back.input).toHaveValue("");
  back.key("Escape");
});

it("保存中に再編集して Escape なら未発行分だけ取り消す", async () => {
  const write = pending();
  const view = open("header", "", write.save);
  await act(() => userEvent.keyboard("first{Enter}later{Escape}"));
  expect(write.save).toHaveBeenCalledExactlyOnceWith("first");
  expect(view.close).toHaveBeenCalledOnce();
  expect(getBeatDraft("header")?.text).toBe("first");
  await act(async () => write.reject(new Error("failed")));
  const back = open();
  expect(back.input).toHaveValue("first");
  back.key("Escape");
  expect(getBeatDraft("header")).toBeUndefined();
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
  expect(getBeatDraft("header")?.text).toBe("abc");
  back.key("Escape");
  expect(getBeatDraft("header")).toBeUndefined();
});

it("保存した後に打った分と別の欄を、それぞれの成功まで残す", async () => {
  const otherWrite = pending();
  const other = open("cell", "", otherWrite.save);
  fireEvent.change(other.input, { target: { value: "other" } });
  other.key("Enter");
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
  expect(getBeatDraft("header")).toBeUndefined();
  expect(getBeatDraft("cell")?.text).toBe("other");
  await act(async () => otherWrite.resolve());
  expect(otherWrite.save).toHaveBeenCalledExactlyOnceWith("other");
  expect(other.close).not.toHaveBeenCalled();
  expect(getBeatDraft("cell")).toBeUndefined();
});

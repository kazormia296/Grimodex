import { useEffect, useLayoutEffect, useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  getConfig,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { shouldVetoBeforeUnload } from "@/application/bootstrap/closeUnload";
import { createCloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
  isQuiescenceLeaseActive,
  isRendererTeardownStarted,
} from "@/application/lifecycle/quiescenceLease";
import { CloseSaveFailureDialog } from "@/components/CloseSaveFailureDialog";
import { finishBeatDraft, getBeatDraft } from "./beatDraft";
import { BeatPopover } from "./menu/BeatPopover";

afterEach(async () => {
  cleanup();
  _resetQuiescenceLeasesForTests();
  const draft = getBeatDraft("header");
  if (draft) await finishBeatDraft("header", draft);
});

const type = (keys: string) => act(() => userEvent.keyboard(keys));
const pressKey = (key: string) =>
  getConfig().asyncWrapper(() => userEvent.keyboard(`{${key}}`));
// Radix は退場中も capture で Escape を処理する。欄に渡す打鍵は退場後に送る。
const waitForDialogExit = () =>
  waitFor(() =>
    expect(screen.queryByRole("alertdialog", { hidden: true })).toBeNull(),
  );
const click = (name: string) =>
  act(() => userEvent.click(screen.getByRole("button", { name })));

// 欄は直接描画し、終了要求とダイアログの順は BootstrapHost に合わせる。
function setup(initialText = "") {
  const save = vi.fn(async () => {});
  const onPopoverClose = vi.fn();
  const close = vi.fn(async () => {});
  const failure = vi.fn();
  const onExport = vi.fn();
  const onDialogClosed = vi.fn();
  function Host() {
    const [failed, setFailed] = useState(false);
    const [editing, setEditing] = useState(true);
    const [controller] = useState(() =>
      createCloseQuiescenceController({
        hasImmediateVeto: () => false,
        confirmClose: () => true,
        flush: flushStrictQuiescence,
        close,
        onFailure(error) {
          failure(error);
          setFailed(true);
        },
      }),
    );
    useEffect(() => controller.cancel, [controller]);
    useLayoutEffect(() => {
      if (!failed) onDialogClosed();
    }, [failed]);
    return (
      <>
        <CloseSaveFailureDialog
          open={failed}
          onCancel={() => {
            controller.cancel();
            setFailed(false);
          }}
          onRetry={() => {
            setFailed(false);
            controller.retry();
          }}
          onExport={onExport}
          onDiscard={controller.discardAndClose}
        />
        <button onClick={controller.handleCloseRequest}>終了要求</button>
        {editing && (
          <BeatPopover
            field="header"
            anchorX={10}
            anchorY={10}
            initialText={initialText}
            onConfirm={save}
            onClose={() => {
              onPopoverClose();
              setEditing(false);
            }}
          />
        )}
      </>
    );
  }
  render(<Host />);
  const input = screen.getByRole("textbox");
  const request = screen.getByRole("button", { name: "終了要求" });
  // 窓の終了要求は欄の外の mousedown を伴わない。
  const requestClose = () => fireEvent.click(request);
  return {
    input,
    request,
    requestClose,
    save,
    onPopoverClose,
    close,
    failure,
    onExport,
    onDialogClosed,
  };
}

async function refuseClose() {
  const view = setup();
  await type("abc");
  view.requestClose();
  await screen.findByRole("alertdialog");
  expect(view.failure).toHaveBeenCalledWith(
    expect.objectContaining({
      failures: [
        expect.objectContaining({ stage: "participants" }),
        expect.objectContaining({ stage: "unresolved-editor" }),
      ],
    }),
  );
  expect(view.close).not.toHaveBeenCalled();
  expect(view.input.closest("[inert]")).not.toBeNull();
  return view;
}

it.each(["Enter", "Escape"])(
  "終了失敗のキャンセル後、欄を押し直さずに入力を続けて %s できる",
  async (key) => {
    const { input, save } = await refuseClose();
    await click("キャンセル");
    await type("d");
    expect(input).toHaveValue("abcd");
    if (key === "Escape") await waitForDialogExit();
    await pressKey(key);
    if (key === "Enter") expect(save).toHaveBeenCalledExactlyOnceWith("abcd");
    else expect(save).not.toHaveBeenCalled();
    expect(input).not.toBeInTheDocument();
    expect(shouldVetoBeforeUnload(true, null)).toBe(false);
  },
);

it.each(["Enter", "Escape"])(
  "終了失敗を Escape で閉じても欄は残り、続けて入力して %s できる",
  async (key) => {
    const { input, save } = await refuseClose();
    // act で打鍵全体をまとめず、capture と bubble の間の lease 解除を実際に通す。
    await pressKey("Escape");
    expect(isQuiescenceLeaseActive()).toBe(false);
    expect(input).toHaveFocus();
    await type("d");
    expect(input).toHaveValue("abcd");
    if (key === "Escape") await waitForDialogExit();
    await pressKey(key);
    if (key === "Enter") expect(save).toHaveBeenCalledExactlyOnceWith("abcd");
    else expect(save).not.toHaveBeenCalled();
    expect(input).not.toBeInTheDocument();
    expect(shouldVetoBeforeUnload(true, null)).toBe(false);
  },
);

it.each(["Escape", "Enter"])(
  "window の capture で処理済みの %s では稿を保ち、押し直した時だけ処理する",
  async (key) => {
    const { input, save, onPopoverClose } = setup();
    await type("abc");
    expect(input).toHaveFocus();
    const draft = getBeatDraft("header");
    window.addEventListener("keydown", (event) => event.preventDefault(), {
      capture: true,
      once: true,
    });
    await pressKey(key);
    expect(save).not.toHaveBeenCalled();
    expect(onPopoverClose).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
    expect(input).toHaveValue("abc");
    expect(getBeatDraft("header")).toBe(draft);
    expect(draft?.text).toBe("abc");
    expect(shouldVetoBeforeUnload(true, null)).toBe(true);

    await pressKey(key);
    if (key === "Enter") expect(save).toHaveBeenCalledExactlyOnceWith("abc");
    else expect(save).not.toHaveBeenCalled();
    expect(onPopoverClose).toHaveBeenCalledOnce();
    expect(input).not.toBeInTheDocument();
    expect(getBeatDraft("header")).toBeUndefined();
    expect(shouldVetoBeforeUnload(true, null)).toBe(false);
  },
);

it.each(["Escape", "Enter"])(
  "終了失敗を閉じた %s の長押しでは稿を保ち、離して押し直した時だけ処理する",
  async (key) => {
    const { input, save } = await refuseClose();
    if (key === "Enter") {
      const cancel = screen.getByRole("button", { name: "キャンセル" });
      cancel.focus();
      expect(cancel).toHaveFocus();
    }
    try {
      await getConfig().asyncWrapper(() => userEvent.keyboard(`{${key}>}`));
      expect(isQuiescenceLeaseActive()).toBe(false);
      expect(input).toHaveFocus();
      if (key === "Escape") await waitForDialogExit();
      // 実窓の自動リピートの代わりに、キーを離す前に復帰した欄へ送る。
      fireEvent.keyDown(input, { key, repeat: true });
      expect(save).not.toHaveBeenCalled();
      expect(input).toHaveFocus();
      expect(input).toHaveValue("abc");
      expect(getBeatDraft("header")?.text).toBe("abc");
      expect(shouldVetoBeforeUnload(true, null)).toBe(true);
    } finally {
      await getConfig().asyncWrapper(() => userEvent.keyboard(`{/${key}}`));
    }
    await pressKey(key);
    if (key === "Enter") expect(save).toHaveBeenCalledExactlyOnceWith("abc");
    else expect(save).not.toHaveBeenCalled();
    expect(input).not.toBeInTheDocument();
    expect(getBeatDraft("header")).toBeUndefined();
    expect(shouldVetoBeforeUnload(true, null)).toBe(false);
  },
);

it("欄の外でも Escape の繰り返しでは閉じず、押し直すと閉じる", async () => {
  const { input, request, save, onPopoverClose } = setup();
  await type("abc");
  request.focus();
  expect(request).toHaveFocus();
  fireEvent.keyDown(request, { key: "Escape", repeat: true });
  expect(input).toBeInTheDocument();
  fireEvent.keyUp(request, { key: "Escape" });
  expect(getBeatDraft("header")?.text).toBe("abc");
  expect(shouldVetoBeforeUnload(true, null)).toBe(true);
  await type("{Escape}");
  expect(input).not.toBeInTheDocument();
  expect(onPopoverClose).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
  expect(getBeatDraft("header")).toBeUndefined();
  expect(shouldVetoBeforeUnload(true, null)).toBe(false);
});

it.each(["欄内", "欄外"])(
  "%s の keyCode 229 の Escape は稿を保つ",
  async (where) => {
    const { input, request, onPopoverClose } = setup();
    await type("abc");
    const target = where === "欄内" ? input : request;
    target.focus();
    expect(fireEvent.keyDown(target, { key: "Escape", keyCode: 229 })).toBe(
      true,
    );
    expect(onPopoverClose).not.toHaveBeenCalled();
    expect(input).toHaveValue("abc");
    expect(getBeatDraft("header")?.text).toBe("abc");
    expect(shouldVetoBeforeUnload(true, null)).toBe(true);
  },
);

it.each(["Enter", "Space"])(
  "Tab で選んだキャンセルを %s で押しても欄を確定・取消しない",
  async (key) => {
    const { input, save } = await refuseClose();
    const cancel = screen.getByRole("button", { name: "キャンセル" });
    await type("{Shift>}{Tab}{/Shift}{Tab}");
    expect(cancel).toHaveFocus();
    await getConfig().asyncWrapper(() => userEvent.keyboard(`{${key}}`));
    expect(input).toHaveFocus();
    expect(input).toHaveValue("abc");
    expect(save).not.toHaveBeenCalled();
    expect(getBeatDraft("header")?.text).toBe("abc");
    await type("d");
    expect(input).toHaveValue("abcd");
  },
);

it.each([
  ["途中のカーソル", "c{ArrowLeft}", "ac"],
  ["範囲選択", "xc{ArrowLeft}{Shift>}{ArrowLeft}{/Shift}", "axc"],
])("初回は末尾に入力し、終了取消後は%sを保つ", async (_, keys, before) => {
  const { input, requestClose, save } = setup("a");
  await type(keys);
  expect(input).toHaveValue(before);
  requestClose();
  await screen.findByRole("alertdialog");
  await click("キャンセル");
  await type("b");
  expect(input).toHaveValue("abc");
  await type("{Enter}");
  expect(save).toHaveBeenCalledExactlyOnceWith("abc");
});

it.each(["解除前", "解除直後"])(
  "再試行・書き出し後、終了 lease の%sに再取得したら最後の解除まで固定する",
  async (when) => {
    const { input, failure, onExport, onDialogClosed } = await refuseClose();
    const focused = vi.fn();
    input.addEventListener("focus", focused);
    await click("保存を再試行");
    await vi.waitFor(() => expect(failure).toHaveBeenCalledTimes(2));
    expect(input.closest("[inert]")).not.toBeNull();
    await click("復旧用ファイルを書き出す");
    expect(onExport).toHaveBeenCalledOnce();
    expect(isQuiescenceLeaseActive("window-close")).toBe(true);
    // 終了自体は lease を保持する。別の取得を取消の前、または同じ描画の中に挟む。
    let next!: ReturnType<typeof acquireQuiescenceLease>;
    const relock = () => {
      next = acquireQuiescenceLease("workspace-open");
    };
    if (when === "解除前") relock();
    else onDialogClosed.mockImplementationOnce(relock);
    await click("キャンセル");
    expect(input.closest("[inert]")).not.toBeNull();
    await type("x");
    expect(input).toHaveValue("abc");
    expect(focused).not.toHaveBeenCalled();
    act(() => next.release());
    await type("d");
    expect(input).toHaveValue("abcd");
  },
);

it.each(["body", "閉じたダイアログ"])(
  "固定前に Tab で離れた欄には解除時のフォーカスが%sでも戻さない",
  async (active) => {
    const { input, requestClose, onDialogClosed } = setup();
    render(<button>移動先</button>);
    const next = screen.getByRole("button", { name: "移動先" });
    await getConfig().asyncWrapper(() => userEvent.keyboard("abc{Tab}"));
    expect(next).toHaveFocus();
    const focused = vi.fn();
    input.addEventListener("focus", focused);
    if (active === "body") {
      let lease!: ReturnType<typeof acquireQuiescenceLease>;
      act(() => {
        lease = acquireQuiescenceLease("workspace-open");
      });
      next.blur();
      expect(document.body).toHaveFocus();
      act(() => lease.release());
    } else {
      requestClose();
      const dialog = await screen.findByRole("alertdialog");
      onDialogClosed.mockImplementationOnce(() =>
        document.activeElement?.closest(
          '[role="alertdialog"][data-state="closed"]',
        ),
      );
      await pressKey("Escape");
      expect(onDialogClosed).toHaveReturnedWith(dialog);
    }
    expect(isQuiescenceLeaseActive()).toBe(false);
    expect(focused).not.toHaveBeenCalled();
    expect(input).toHaveValue("abc");
    expect(getBeatDraft("header")?.text).toBe("abc");
  },
);

it("切替中に別の操作先へ移ったフォーカスは中止後に奪わない", () => {
  const { request, input } = setup();
  let lease!: ReturnType<typeof acquireQuiescenceLease>;
  act(() => {
    lease = acquireQuiescenceLease("workspace-open");
  });
  request.focus();
  act(() => lease.release());
  expect(request).toHaveFocus();
  expect(input.closest("[inert]")).toBeNull();
});

it("通常終了で lease を解いても、窓の破棄まで初入力を受けず unload を拒まない", async () => {
  const { input, requestClose, close } = setup();
  let accepted!: () => void;
  close.mockReturnValueOnce(
    new Promise<void>((resolve) => (accepted = resolve)),
  );
  await act(async () => {
    requestClose();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  });
  expect(isQuiescenceLeaseActive("window-close")).toBe(true);
  expect(input).not.toHaveFocus();
  await act(async () => accepted());
  expect(isRendererTeardownStarted()).toBe(true);
  expect(isQuiescenceLeaseActive()).toBe(false);
  expect.soft(input).not.toHaveFocus();
  input.focus();
  await type("x");
  expect.soft(input).not.toHaveFocus();
  expect.soft(input).toHaveValue("");
  expect.soft(getBeatDraft("header")).toBeUndefined();
  expect(shouldVetoBeforeUnload(true, null)).toBe(false);
});

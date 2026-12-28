import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { cdp, userEvent } from "vitest/browser";
import { shouldVetoBeforeUnload } from "@/application/bootstrap/closeUnload";
import { createCloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import {
  flushStrictQuiescence,
  flushWritersBeforeRestore,
} from "@/application/lifecycle/quiescenceCoordinator";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import {
  collectQuiescenceParticipantRecovery,
  registerQuiescenceParticipant,
} from "@/application/lifecycle/quiescenceParticipants";
import { isInlineAiBlockingLeave } from "@/features/editor/inlineAi/pendingGuard";
import {
  hasUnresolvedEditorChanges,
  setUnresolvedEditorChanges,
} from "@/lib/editorQuiescence";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import { finishBeatDraft, getBeatDraft } from "./beatDraft";
import { BeatPopover } from "./menu/BeatPopover";

// 本体の窓では行見出しとセルの両メニューから開ける欄を、ここでは app-shell の外に直接描画する。
function open(field = "header", save = vi.fn(async (_text: string) => {})) {
  const view = render(
    <BeatPopover
      field={field}
      anchorX={10}
      anchorY={10}
      initialText=""
      onConfirm={save}
      onClose={() => view.unmount()}
    />,
  );
  return { input: screen.getByRole("textbox"), save, unmount: view.unmount };
}

afterEach(async () => {
  cleanup();
  for (const field of ["header", "cell"]) {
    const draft = getBeatDraft(field);
    if (draft) await finishBeatDraft(field, draft);
  }
  setUnresolvedEditorChanges(false);
});

const type = (keys: string) => act(() => userEvent.keyboard(keys));

// OS の IME ではなく、Chromium に変換中の文字を送る。
function compose() {
  const browser = cdp() as unknown as {
    send(method: string, params: object): Promise<unknown>;
  };
  return browser.send("Input.imeSetComposition", {
    text: "にほ",
    selectionStart: 2,
    selectionEnd: 2,
  });
}

function lock() {
  let lease!: ReturnType<typeof acquireQuiescenceLease>;
  act(() => {
    lease = acquireQuiescenceLease("workspace-open");
  });
  return () => act(() => lease.release());
}

async function check(blocked: boolean) {
  expect(isInlineAiBlockingLeave()).toBe(false);
  expect(collectQuiescenceParticipantRecovery()).toEqual([]);
  expect.soft(shouldVetoBeforeUnload(true, null)).toBe(blocked);
  if (blocked) {
    await expect(flushStrictQuiescence()).rejects.toMatchObject({
      failures: [{ stage: "participants" }, { stage: "unresolved-editor" }],
    });
  } else {
    await expect(flushStrictQuiescence()).resolves.toBeUndefined();
  }
}

it("入力・離脱後の保存失敗・別稿の取消を経て最後の保存成功まで拒む", async () => {
  let reject!: (error: Error) => void;
  const save = vi
    .fn(async (_text: string) => {})
    .mockReturnValueOnce(new Promise<void>((_, fail) => (reject = fail)));
  const first = open("cell", save);
  await check(false);
  await type("abc");
  await check(true);
  await type("{Enter}");
  expect(save).toHaveBeenCalledExactlyOnceWith("abc");
  first.unmount();
  await check(true);
  await act(async () => reject(new Error()));
  await check(true);
  open();
  await type("x{Escape}");
  expect(getBeatDraft("header")).toBeUndefined();
  await check(true);
  expect(open("cell", save).input).toHaveValue("abc");
  await type("{Enter}");
  expect(save).toHaveBeenNthCalledWith(2, "abc");
  await check(false);
});

it("欄を開いたまま保存に失敗してから離脱しても、同じ稿で再試行できる", async () => {
  const save = vi
    .fn(async (_text: string) => {})
    .mockRejectedValueOnce(new Error());
  const first = open("cell", save);
  await type("abc{Enter}");
  expect(save).toHaveBeenCalledExactlyOnceWith("abc");
  expect(first.input).toBeInTheDocument();
  expect(getBeatDraft("cell")?.saving).toBeUndefined();
  await check(true);
  first.unmount();
  await check(true);
  open();
  await type("x{Escape}");
  expect(getBeatDraft("header")).toBeUndefined();
  await check(true);
  expect(open("cell", save).input).toHaveValue("abc");
  await type("{Enter}");
  expect(save).toHaveBeenNthCalledWith(2, "abc");
  await check(false);
});

it("本文の保存で稿の旗は消えず、稿の取消で本文の旗も消えない", async () => {
  open();
  await type("a");
  setUnresolvedEditorChanges(false);
  expect(hasUnresolvedEditorChanges()).toBe(true);
  setUnresolvedEditorChanges(true);
  await type("{Escape}");
  expect(hasUnresolvedEditorChanges()).toBe(true);
  setUnresolvedEditorChanges(false);
  await check(false);
});

it("lease も未確定の確認もない作品の復元は参加者の拒否で止まる", async () => {
  const { input } = open();
  fireEvent.keyDown(input, { key: "Process", keyCode: 229 });
  await expect(flushWritersBeforeRestore()).rejects.toThrow(AggregateError);
  await type("{Escape}");
  await expect(flushWritersBeforeRestore()).resolves.toBeUndefined();
});

async function typeDuringFlush(
  stage: "participants" | "timelapse",
  input: HTMLElement,
) {
  let resume!: () => void;
  const wait = new Promise<void>((resolve) => (resume = resolve));
  const flush = vi.fn(() => wait);
  const unregister =
    stage === "participants"
      ? registerQuiescenceParticipant({ id: "other", flush })
      : registerQuiescenceProvider({
          id: createQuiescenceProviderId("other"),
          stage,
          flush,
        });
  const result = flushStrictQuiescence();
  try {
    await vi.waitFor(() => expect(flush).toHaveBeenCalledOnce());
    input.focus();
    await type("a");
    await compose();
  } finally {
    resume();
    unregister();
  }
  return result;
}

it.each(["participants", "timelapse"] as const)(
  "%s を待つ間、lease があれば初入力・変換開始を受けない",
  async (stage) => {
    const { input } = open();
    const release = lock();
    try {
      await typeDuringFlush(stage, input);
      expect(input).toHaveValue("");
      expect(getBeatDraft("header")).toBeUndefined();
      expect(input.closest("[inert]")).not.toBeNull();
    } finally {
      release();
    }
    await check(false);
  },
);

it("lease なしで参加者を写し取った後の初入力を未確定の確認で拾う", async () => {
  const { input } = open();
  await expect(typeDuringFlush("participants", input)).rejects.toMatchObject({
    failures: [{ stage: "unresolved-editor" }],
  });
  expect(input).toHaveValue("aにほ");
  expect(shouldVetoBeforeUnload(true, null)).toBe(true);
});

it.each(["Enter", "Escape"])(
  "変換中に静止を拒んでも打った分を保ち、解除後に続けて入力して %s できる",
  async (key) => {
    const { input, save } = open();
    await type("a");
    await compose();
    expect(input).toHaveValue("aにほ");
    const id = getBeatDraft("header")?.id;
    const release = lock();
    try {
      await check(true);
      await type("x");
      expect(input).toHaveValue("aにほ");
      expect(getBeatDraft("header")).toMatchObject({ id, text: "aにほ" });
    } finally {
      release();
    }
    await type(`b{${key}}`);
    if (key === "Enter") expect(save).toHaveBeenCalledExactlyOnceWith("aにほb");
    else expect(save).not.toHaveBeenCalled();
    expect(input).not.toBeInTheDocument();
    await check(false);
  },
);

it("終了の明示破棄の許可は native close 要求後の trusted unload 一回で消費する", async () => {
  const { input } = open();
  fireEvent.keyDown(input, { key: "a" });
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
    await act(async () => {
      controller.handleCloseRequest({ preventDefault: vi.fn() });
      await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce());
    });
    expect(close).not.toHaveBeenCalled();
    controller.discardAndClose();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(shouldVetoBeforeUnload(true, controller)).toBe(true);
    controller.handleCloseRequest({ preventDefault: vi.fn() });
    expect(shouldVetoBeforeUnload(false, controller)).toBe(true);
    expect(shouldVetoBeforeUnload(true, controller)).toBe(false);
    expect(shouldVetoBeforeUnload(true, controller)).toBe(true);
  } finally {
    act(() => controller.cancel());
  }
  await type("{Escape}");
  await check(false);
});

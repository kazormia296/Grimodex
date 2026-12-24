// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  discardDetachedDrafts,
  holdDetachedDraft,
  settleDetachedDrafts,
  takeDetachedDraft,
  useDetachedDraft,
} from "./detachedDrafts";
import type { AutoSaveStatus } from "./useAutoSave";

describe("預かった下書きの保存", () => {
  const makeSource = (
    key: string,
    status: () => AutoSaveStatus,
    flush: () => Promise<void>,
  ) => {
    const source = {
      read: () => ({ value: "draft", base: "base" }),
      status,
      flush,
      cancel: vi.fn(),
    };
    holdDetachedDraft(key, source);
    return source;
  };
  it("保存の済んだ下書きは送り直さない", async () => {
    const flush = vi.fn(async () => {});
    makeSource("settle-clean", () => "clean", flush);
    await expect(settleDetachedDrafts("settle-clean")).resolves.toBeUndefined();
    expect(flush).not.toHaveBeenCalled();
  });
  it("預かった下書きは保存し直してから返る", async () => {
    let status: AutoSaveStatus = "unsaved";
    const flush = vi.fn(async () => {
      status = "clean";
    });
    makeSource("settle-unsaved", () => status, flush);
    await expect(
      settleDetachedDrafts("settle-unsaved"),
    ).resolves.toBeUndefined();
    expect(flush).toHaveBeenCalledOnce();
  });
  it("保存し直しが失敗した時は reject する", async () => {
    makeSource(
      "settle-reject",
      () => "unsaved",
      async () => {
        throw new Error("save failed");
      },
    );
    await expect(settleDetachedDrafts("settle-reject")).rejects.toThrow(
      "save failed",
    );
  });
  it("保存し直しの後も残る時は reject する", async () => {
    makeSource(
      "settle-remains",
      () => "unsaved",
      async () => {},
    );
    await expect(settleDetachedDrafts("settle-remains")).rejects.toThrow();
  });
});

describe("useDetachedDraft", () => {
  it("実行中の保存が書かずに成功で返っても（帯で止まった欄）、下書きを移す", async () => {
    let status: AutoSaveStatus = "saving";
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => (settle = resolve));
    const restore = vi.fn();
    const field = (value: string) => ({
      read: () => ({ value, base: "base" }),
      canRestore: () => true,
      isEdited: () => false,
      restore,
    });
    const handle = {
      status: () => status,
      flush: () => settled,
      cancel: vi.fn(),
    };
    const old = renderHook(() =>
      useDetachedDraft("unit:paused", handle, field("draft")),
    );
    old.unmount();
    renderHook(() =>
      useDetachedDraft(
        "unit:paused",
        { status: () => "clean", flush: async () => {}, cancel: () => {} },
        field("fresh"),
      ),
    );
    expect(restore).not.toHaveBeenCalled();

    status = "unsaved";
    await act(async () => {
      settle();
      await settled;
    });

    expect(restore).toHaveBeenCalledWith({ value: "draft", base: "base" });
    expect(handle.cancel).toHaveBeenCalled();
  });
});

it("指定の鍵だけを取り消し、実行中の保存が後で失敗しても下書きを戻さない", async () => {
  const key = "unit:discard";
  const otherKey = "unit:discard-other";
  let status: AutoSaveStatus = "saving";
  let rejectSave!: (error: Error) => void;
  const saving = new Promise<void>((_, reject) => (rejectSave = reject));
  const queued = {
    read: () => ({ value: "queued", base: "base" }),
    status: (): AutoSaveStatus => "unsaved",
    flush: async () => {},
    cancel: vi.fn(),
  };
  const inFlight = {
    read: () => ({ value: "saving", base: "base" }),
    status: () => status,
    flush: () => saving,
    cancel: vi.fn(() => {
      if (status !== "saving") status = "clean";
    }),
  };
  const other = { ...queued, cancel: vi.fn() };
  const restore = vi.fn();
  const target = () => ({
    canRestore: () => true,
    isEdited: () => false,
    restore,
  });
  holdDetachedDraft(key, queued);
  holdDetachedDraft(key, inFlight);
  holdDetachedDraft(otherKey, other);
  takeDetachedDraft(key, target, () => true);

  discardDetachedDrafts(key);
  expect(queued.cancel).toHaveBeenCalledOnce();
  expect(inFlight.cancel).toHaveBeenCalledOnce();
  expect(other.cancel).not.toHaveBeenCalled();

  status = "unsaved";
  rejectSave(new Error("save failed"));
  await expect(saving).rejects.toThrow("save failed");
  expect(inFlight.status()).toBe("clean");
  takeDetachedDraft(key, target, () => true);
  expect(restore).not.toHaveBeenCalled();
  takeDetachedDraft(otherKey, target, () => true);
  expect(restore).toHaveBeenCalledExactlyOnceWith({
    value: "queued",
    base: "base",
  });
});

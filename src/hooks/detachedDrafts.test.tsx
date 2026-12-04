// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useDetachedDraft } from "./detachedDrafts";
import type { AutoSaveStatus } from "./useAutoSave";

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

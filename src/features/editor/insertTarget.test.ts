import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Editor } from "@tiptap/core";

const error = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { error } }));

import { resolveInsertEditor } from "./insertTarget";
import { useTabStore } from "./tabStore";

const editor = (state: Partial<Editor> = {}) =>
  ({ isDestroyed: false, isEditable: true, ...state }) as Editor;
const primary = editor();
const right = editor();
const slots = { editor: primary, rightEditor: right };

function tabs(state: {
  secondaryGroupOpen: boolean;
  activeGroupIndex: 0 | 1;
  isLinearMode?: boolean;
}) {
  useTabStore.setState({ isLinearMode: false, ...state });
}

beforeEach(() => error.mockClear());

describe("resolveInsertEditor", () => {
  it("1 枚表示と縦並びは、今までどおり主のエディタ", () => {
    tabs({ secondaryGroupOpen: false, activeGroupIndex: 0 });
    expect(resolveInsertEditor(slots)).toBe(primary);
    tabs({
      secondaryGroupOpen: true,
      activeGroupIndex: 1,
      isLinearMode: true,
    });
    expect(resolveInsertEditor(slots)).toBe(primary);
    tabs({ secondaryGroupOpen: false, activeGroupIndex: 0 });
    expect(resolveInsertEditor({ editor: null, rightEditor: null })).toBeNull();
    expect(error).not.toHaveBeenCalled();
  });

  it("分割は、最後に操作した区画", () => {
    tabs({ secondaryGroupOpen: true, activeGroupIndex: 0 });
    expect(resolveInsertEditor(slots)).toBe(primary);
    tabs({ secondaryGroupOpen: true, activeGroupIndex: 1 });
    expect(resolveInsertEditor(slots)).toBe(right);
  });

  it("操作した区画のエディタは、操作中の区画より優先する", () => {
    tabs({ secondaryGroupOpen: true, activeGroupIndex: 1 });
    expect(resolveInsertEditor(slots, primary)).toBe(primary);
  });

  it("分割で入れられない時は、左へ回さずに知らせる", () => {
    tabs({ secondaryGroupOpen: true, activeGroupIndex: 1 });
    expect(
      resolveInsertEditor({ editor: primary, rightEditor: null }),
    ).toBeNull();
    for (const origin of [
      editor({ isEditable: false }),
      editor({ isDestroyed: true }),
    ]) {
      expect(resolveInsertEditor(slots, origin)).toBeNull();
    }
    expect(error).toHaveBeenCalledTimes(3);
    // 挿し込む前の薄い表示は、知らせない。
    resolveInsertEditor(
      { editor: primary, rightEditor: null },
      undefined,
      false,
    );
    expect(error).toHaveBeenCalledTimes(3);
  });
});

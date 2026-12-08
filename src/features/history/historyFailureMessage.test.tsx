// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import i18next from "i18next";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetQuiescenceLeasesForTests } from "@/application/lifecycle/quiescenceLease";
import { IpcInvokeError } from "@/lib/tauri";
import {
  setHistoryDropHandler,
  useGlobalHistoryStore,
} from "@/store/globalHistoryStore";
import { HistoryButtons } from "./HistoryButtons";

vi.mock("@/lib/platform", () => ({
  formatShortcut: (shortcut: string) => shortcut,
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() },
}));

const history = () => useGlobalHistoryStore.getState();
const dropped = vi.fn();

function push(label: string, fail?: string) {
  const replay = async () => {
    if (fail) throw new Error(fail);
  };
  history().push({ kind: "scenes", label, undo: replay, redo: replay });
}

describe("取り消しの失敗で履歴が全部消えた時の知らせ", () => {
  beforeEach(() => {
    _resetQuiescenceLeasesForTests();
    history().clear();
    vi.clearAllMocks();
    setHistoryDropHandler(dropped);
  });

  afterEach(() => {
    cleanup();
    history().clear();
    setHistoryDropHandler(null);
  });

  it("失敗した段の名前で、知らせを 1 つだけ出す", async () => {
    push("前の操作");
    push("一括改名", "CODEX_RENAME_VERSION_MISMATCH: stale");
    render(<HistoryButtons />);

    fireEvent.click(screen.getByTitle(/一括改名/));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("history.clearedByFailure", { label: "一括改名" }),
    );
    expect(toast.warning).not.toHaveBeenCalled();
    expect(dropped).not.toHaveBeenCalled();
    expect(history().past).toEqual([]);
  });

  it("やり直しの失敗で全部消えた時も、同じ知らせを 1 つ出す", async () => {
    history().push({
      kind: "scenes",
      label: "線の改名",
      undo: async () => {},
      redo: async () => {
        throw new Error("PLOT_THREAD_VERSION_MISMATCH: expected 2, found 3");
      },
    });
    await history().undo();
    render(<HistoryButtons />);

    fireEvent.click(screen.getByTitle(/線の改名/));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("history.clearedByFailure", { label: "線の改名" }),
    );
    expect(toast.warning).not.toHaveBeenCalled();
    expect(history().future).toEqual([]);
  });

  it("作品の切替などで履歴を空にする時は、知らせを出さない", () => {
    push("操作");
    render(<HistoryButtons />);

    history().clear();

    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(dropped).not.toHaveBeenCalled();
  });

  it("段が残る失敗は、今までの文のまま", async () => {
    history().push({
      kind: "scenes",
      label: "削除",
      undo: async () => {
        throw new IpcInvokeError("tree_node_delete", {
          code: "UNKNOWN",
          message: "timed out",
          retryable: true,
          outcome: "unknown",
        });
      },
      redo: async () => {},
    });
    render(<HistoryButtons />);

    fireEvent.click(screen.getByTitle(/削除/));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith(i18next.t("history.undoError"));
    expect(history().past).toHaveLength(1);
  });

  it("名前の無い段でも、元の失敗をそのまま投げる", async () => {
    push(undefined as unknown as string, "restore is missing");

    await expect(history().undo()).rejects.toThrow("restore is missing");
    expect(history().past).toEqual([]);
  });

  it("版の衝突で段が外れるだけの時は、全部消えた文を出さない", async () => {
    push("前の操作");
    push("改題", "version conflict");

    await history().undo();

    expect(dropped).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(history().past).toHaveLength(1);
  });
});

// @vitest-environment happy-dom
/**
 * 適用の失敗を作者に知らせる。対象の版が進んで拒否された時（何も書き換わっていない）は、
 * そう伝えて確認画面を閉じる（準備時の版が古く、押し直しても同じ失敗になる）。それ以外の
 * 失敗は書き換わっているかもしれないので、そうは言わず、確認画面は開いたままにする。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18next from "i18next";
import { toast } from "sonner";

const h = vi.hoisted(() => ({ apply: vi.fn() }));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock("./renameEngine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./renameEngine")>()),
  applyRenamePropagation: h.apply,
}));

vi.mock("@/features/project/projectStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/project/projectStore")>()),
  getCurrentProjectId: () => "project-1",
}));

import { IpcInvokeError } from "@/lib/tauri";
import { RenamePropagationDialog } from "./RenamePropagationDialog";
import { useRenamePropagationStore } from "./renamePropagationStore";
import type { RenameOccurrence } from "./detectOccurrences";

const occurrence = {
  source: {
    kind: "codex-summary",
    refId: "e1",
    baseVersion: 3,
    refLabel: "Alice",
    text: "Alice met",
  },
  from: 0,
  to: 5,
  before: "",
  hit: "Alice",
  after: " met",
  ruby: false,
} as RenameOccurrence;

async function openAndApply() {
  useRenamePropagationStore.getState().open({
    entryId: "e1",
    oldName: "Alice",
    newName: "Bobby",
    result: { occurrences: [occurrence], ambiguous: false },
  });
  render(<RenamePropagationDialog />);
  const apply = await screen.findByRole("button", {
    name: i18next.t("codex.rename.applyButton", { count: 1 }),
  });
  // 既定の選択は effect で入る。
  await waitFor(() => expect(apply).toBeEnabled());
  await userEvent.click(apply);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  useRenamePropagationStore.getState().close();
});

afterEach(() => {
  cleanup();
  useRenamePropagationStore.getState().close();
  vi.restoreAllMocks();
});

describe("RenamePropagationDialog の適用の失敗", () => {
  it("対象の版が進んで拒否された：何も書き換えていないと伝え、確認画面を閉じる", async () => {
    h.apply.mockRejectedValue(
      new IpcInvokeError("codex_rename_apply", {
        code: "UNKNOWN",
        message:
          "CODEX_RENAME_VERSION_MISMATCH: target 'e1' is missing, outside project 'project-1', or expected version 3 is stale",
        retryable: false,
        outcome: "failed",
      }),
    );
    await openAndApply();
    await waitFor(() =>
      expect(useRenamePropagationStore.getState().pending).toBeNull(),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("codex.rename.applyStale"),
    );
    expect(useRenamePropagationStore.getState().isApplying).toBe(false);
  });

  it("コロンの無い message でも、版の拒否として扱う", async () => {
    h.apply.mockRejectedValue(
      new IpcInvokeError("codex_rename_apply", {
        code: "UNKNOWN",
        message: "CODEX_RENAME_VERSION_MISMATCH target 'e1' stale",
        retryable: false,
        outcome: "failed",
      }),
    );
    await openAndApply();
    await waitFor(() =>
      expect(useRenamePropagationStore.getState().pending).toBeNull(),
    );
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("codex.rename.applyStale"),
    );
  });

  it("commit の後の失敗など：書き換わっているかもしれないと伝え、確認画面は開いたまま", async () => {
    h.apply.mockRejectedValue(
      new Error("Codex rename Native receipt is incomplete"),
    );
    await openAndApply();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("codex.rename.applyFailed"),
    );
    expect(toast.error).not.toHaveBeenCalledWith(
      i18next.t("codex.rename.applyStale"),
    );
    expect(useRenamePropagationStore.getState().pending).not.toBeNull();
    expect(useRenamePropagationStore.getState().isApplying).toBe(false);
  });

  it("IpcInvokeError でない失敗は、message に版の拒否の語があっても『何も書き換えていない』とは言わない", async () => {
    h.apply.mockRejectedValue(
      new Error("CODEX_RENAME_VERSION_MISMATCH: wrapped"),
    );
    await openAndApply();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("codex.rename.applyFailed"),
    );
    expect(useRenamePropagationStore.getState().pending).not.toBeNull();
  });

  it("成功した時は通知を足さず、確認画面を閉じる", async () => {
    h.apply.mockResolvedValue({ applied: 1 });
    await openAndApply();
    await waitFor(() =>
      expect(useRenamePropagationStore.getState().pending).toBeNull(),
    );
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });
});

describe("RenamePropagationDialog のルビの付いた名前", () => {
  it("今のふりがなを入れた欄を出し、書き換えた読みを適用へ渡す", async () => {
    h.apply.mockResolvedValue({ applied: 1, skipped: 0 });
    useRenamePropagationStore.getState().open({
      entryId: "e1",
      oldName: "霧島",
      newName: "榛名",
      result: {
        occurrences: [{ ...occurrence, hit: "霧島", rubyReading: "きりしま" }],
        ambiguous: false,
      },
    });
    render(<RenamePropagationDialog />);
    const input = await screen.findByTestId("rename-ruby-reading");
    await waitFor(() => expect(input).toHaveValue("きりしま"));
    await userEvent.clear(input);
    await userEvent.type(input, "はるな");
    await userEvent.click(
      screen.getByRole("button", {
        name: i18next.t("codex.rename.applyButton", { count: 1 }),
      }),
    );
    await waitFor(() =>
      expect(h.apply).toHaveBeenCalledWith(
        expect.objectContaining({ rubyReading: "はるな" }),
      ),
    );
  });

  it("読みが複数ならルビの行だけ既定で外し、選び直しても未編集の欄で読みを統一しない", async () => {
    h.apply.mockResolvedValue({ applied: 3 });
    const occurrences = [undefined, "きりしま", "あいつ"].map(
      (rubyReading, i) => ({
        ...occurrence,
        hit: "霧島",
        from: i * 3,
        to: i * 3 + 2,
        rubyReading,
      }),
    );
    useRenamePropagationStore.getState().open({
      entryId: "e1",
      oldName: "霧島",
      newName: "榛名",
      result: { occurrences, ambiguous: false },
    });
    render(<RenamePropagationDialog />);
    const rows = await screen.findAllByRole("checkbox");
    expect(rows[0]).toBeChecked();
    expect.soft(rows[1]).not.toBeChecked();
    expect.soft(rows[2]).not.toBeChecked();
    await userEvent.click(
      screen.getByText(i18next.t("codex.rename.selectAll")),
    );
    await userEvent.click(
      screen.getByRole("button", {
        name: i18next.t("codex.rename.applyButton", { count: 3 }),
      }),
    );
    expect(h.apply).toHaveBeenCalledWith(
      expect.objectContaining({
        selected: occurrences,
        rubyReading: undefined,
      }),
    );
  });

  it("読みの欄を初期値に書き戻した時は選んだ行をその読みに揃える", async () => {
    h.apply.mockResolvedValue({ applied: 2 });
    const occurrences = ["きりしま", "あいつ"].map((rubyReading, i) => ({
      ...occurrence,
      hit: "霧島",
      from: i * 3,
      to: i * 3 + 2,
      rubyReading,
    }));
    useRenamePropagationStore.getState().open({
      entryId: "e1",
      oldName: "霧島",
      newName: "榛名",
      result: { occurrences, ambiguous: false },
    });
    render(<RenamePropagationDialog />);
    const input = await screen.findByTestId("rename-ruby-reading");
    await userEvent.clear(input);
    await userEvent.type(input, "きりしま");
    await userEvent.click(
      screen.getByText(i18next.t("codex.rename.selectAll")),
    );
    await userEvent.click(
      screen.getByRole("button", {
        name: i18next.t("codex.rename.applyButton", { count: 2 }),
      }),
    );
    expect(h.apply).toHaveBeenCalledWith(
      expect.objectContaining({
        selected: occurrences,
        rubyReading: "きりしま",
      }),
    );
  });

  it("ルビの付いた名前が無ければ、欄を出さない", async () => {
    h.apply.mockResolvedValue({ applied: 1, skipped: 0 });
    await openAndApply();
    expect(screen.queryByTestId("rename-ruby-reading")).toBeNull();
  });
});

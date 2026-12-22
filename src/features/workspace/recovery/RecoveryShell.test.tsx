// @vitest-environment happy-dom
import { act, render, screen } from "@testing-library/react";
import { IpcInvokeError } from "@/lib/tauri";
import { useDebugLogStore } from "@/lib/debugLog";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { RecoveryShell } from "./RecoveryShell";
import type { RecoveryShellState } from "./types";

const restoreRecoveryCandidateMock = vi.hoisted(() => vi.fn());

vi.mock("./api", () => ({
  exportSafeModeDiagnostics: vi.fn(),
  listRecoveryCandidates: vi.fn(),
  quarantineLiveDatabase: vi.fn(),
  restoreRecoveryCandidate: restoreRecoveryCandidateMock,
  verifyRecoveryCandidate: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
  },
}));

const code = "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE";
const message =
  "前の保存の完了を確認できなかったため、復元しませんでした。少し待ってから、もう一度お試しください。";
const failure = {
  code,
  message: code,
  outcome: "failed",
  retryable: false,
  details: { bindingToken: "private-proof" },
} as const;
const refusal = new IpcInvokeError("restore_recovery_candidate", failure);
const recovery: RecoveryShellState = {
  mode: "recovery-required",
  workspacePath: "/workspace/novel",
  reason: "RECOVERY_REQUIRED: migration failed",
  errorCode: "MIGRATION_REPLACE_FAILED",
  snapshotId: "rc_snapshot_1",
  candidates: [
    {
      id: "rc_snapshot_1",
      kind: "migration-snapshot",
      createdAt: "2026-08-10T12:00:00Z",
      schemaVersion: 42,
      appVersion: "0.7.0",
      sizeBytes: 8192,
      checksumStatus: "unverified",
    },
  ],
};

describe("RecoveryShell", () => {
  beforeEach(() => vi.clearAllMocks());

  it("renders recovery candidates and restores by opaque id only", async () => {
    const user = userEvent.setup();
    restoreRecoveryCandidateMock.mockResolvedValueOnce(undefined);

    render(<RecoveryShell recovery={recovery} />);

    expect(screen.getByText("移行前スナップショット")).toBeInTheDocument();
    expect(screen.getByText("2026-08-10T12:00:00Z")).toBeInTheDocument();
    expect(screen.getByText("42")).toBeInTheDocument();
    expect(screen.getByText("未検証")).toBeInTheDocument();
    expect(
      screen.getByText(/通常のパネルはすべて使えません/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "隔離用の複製を作成" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "復元" }));

    expect(restoreRecoveryCandidateMock).toHaveBeenCalledWith("rc_snapshot_1");
  });

  it("保存未決なら候補を保ち、明示操作でだけ再試行できる", async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    const updated = vi.fn();
    let reject!: (error: unknown) => void;
    restoreRecoveryCandidateMock.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    useDebugLogStore.getState().clear();
    render(
      <RecoveryShell
        recovery={recovery}
        onRetryOpen={retry}
        onCandidatesUpdated={updated}
      />,
    );
    await user.click(screen.getByRole("button", { name: "復元" }));
    expect(screen.getByRole("button", { name: "復元中..." })).toBeDisabled();
    await act(async () => reject(refusal));
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
    expect(document.body.innerHTML).not.toContain(failure.details.bindingToken);
    expect(useDebugLogStore.getState().entries).toHaveLength(0);
    expect(screen.getByText("移行前スナップショット")).toBeInTheDocument();
    expect(updated).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(restoreRecoveryCandidateMock).toHaveBeenCalledExactlyOnceWith(
      "rc_snapshot_1",
    );
    const button = screen.getByRole("button", { name: "復元" });
    expect(button).toBeEnabled();
    restoreRecoveryCandidateMock.mockResolvedValueOnce(undefined);
    await user.click(button);
    expect(restoreRecoveryCandidateMock).toHaveBeenCalledTimes(2);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it.each(["別の回復対象", "同じ対象を選び直す場面", "画面離脱"])(
    "%s の後に届いた保存未決の拒否を表示しない",
    async (scenario) => {
      const user = userEvent.setup();
      let reject!: (error: unknown) => void;
      restoreRecoveryCandidateMock.mockReturnValueOnce(
        new Promise((_, fail) => {
          reject = fail;
        }),
      );
      const { rerender, unmount } = render(
        <RecoveryShell recovery={recovery} />,
      );
      await user.click(screen.getByRole("button", { name: "復元" }));
      if (scenario === "画面離脱") unmount();
      else {
        rerender(
          <RecoveryShell recovery={{ ...recovery, workspacePath: "/other" }} />,
        );
        if (scenario === "同じ対象を選び直す場面")
          rerender(<RecoveryShell recovery={recovery} />);
      }
      await act(async () => reject(refusal));
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
      expect(screen.queryByText(message)).not.toBeInTheDocument();
      if (scenario !== "画面離脱")
        expect(screen.getByRole("button", { name: "復元" })).toBeEnabled();
    },
  );

  it.each([
    new Error(code),
    new IpcInvokeError("restore_backup", failure),
    new IpcInvokeError("restore_recovery_candidate", {
      ...failure,
      code: "WORKSPACE_SWITCHING",
    }),
    new IpcInvokeError("restore_recovery_candidate", {
      ...failure,
      code: "IPC_TIMEOUT",
      outcome: "unknown",
    }),
  ])("保存未決以外の失敗は従来の表示を保つ (%#)", async (error) => {
    restoreRecoveryCandidateMock.mockRejectedValueOnce(error);
    render(<RecoveryShell recovery={recovery} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "復元" }));
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(code);
    expect(screen.getByText(code)).toBeInTheDocument();
  });

  it.each([
    [
      "WORKSPACE_DATABASE_IN_USE: another process is using grimodex.db",
      /WORKSPACE_DATABASE_IN_USE.*別のアプリがこのワークスペースを使用中/,
    ],
    [
      "PANEL_WINDOWS_STILL_OPEN: panel close blocked",
      "別の窓を閉じられなかったため、復元しませんでした。別の窓の作業を終えて閉じてから、もう一度復元してください。",
    ],
  ] as const)(
    "shows guidance and preserves the candidates after %s",
    async (error, message) => {
      const user = userEvent.setup();
      restoreRecoveryCandidateMock.mockRejectedValueOnce(new Error(error));
      render(<RecoveryShell recovery={recovery} />);

      await user.click(screen.getByRole("button", { name: "復元" }));

      const notice = await screen.findByText(message);
      expect(notice).toBeInTheDocument();
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(notice.textContent);
      expect(screen.getByText("移行前スナップショット")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "復元" })).toBeEnabled();
    },
  );
});

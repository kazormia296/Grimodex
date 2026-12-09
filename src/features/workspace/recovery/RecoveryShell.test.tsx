// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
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

describe("RecoveryShell", () => {
  it("renders recovery candidates and restores by opaque id only", async () => {
    const user = userEvent.setup();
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
      vi.mocked(toast.error).mockClear();
      restoreRecoveryCandidateMock.mockRejectedValueOnce(new Error(error));
      render(
        <RecoveryShell
          recovery={{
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
          }}
        />,
      );

      await user.click(screen.getByRole("button", { name: "復元" }));

      const notice = await screen.findByText(message);
      expect(notice).toBeInTheDocument();
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(notice.textContent);
      expect(screen.getByText("移行前スナップショット")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "復元" })).toBeEnabled();
    },
  );
});

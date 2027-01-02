// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { IpcInvokeError } from "@/lib/tauri";
import { useDebugLogStore } from "@/lib/debugLog";
import ja from "@/locales/ja.json";
import en from "@/locales/en.json";

/**
 * backup restore Phase 1: バックアップ一覧＋復元 UI のガード。復元は破壊的
 * （ワークスペース全体を置換）なので 2 クリック確認を必須にし、正しい fileName で
 * restoreBackup を呼び、成功後に reload することを固定する。
 */

const apiMock = vi.hoisted(() => ({
  listBackups: vi.fn(),
  restoreBackupWithWorkspaceAuthority: vi.fn(() => Promise.resolve()),
}));
const toastMock = vi.hoisted(() => {
  const fn = vi.fn();
  return Object.assign(fn, { success: vi.fn(), error: vi.fn(), info: vi.fn() });
});
// 各テストで activeWorkspacePath を差し替えられるように可変ホルダにする。
const storeMock = vi.hoisted(() => ({ path: "/ws" as string | null }));
// inline-AI ペンディング判定の戻り値を各テストで差し替える。
const guardMock = vi.hoisted(() => ({ pending: false }));

vi.mock("../backupApi", () => apiMock);
vi.mock("../backupRestoreAuthority", () => ({
  isRestoreRefusedInUse: (error: unknown) =>
    String(error).includes("restore-database-in-use"),
  isTerminalRestoreError: (error: unknown) =>
    String(error).includes("RESTORE_SESSION_LOST") ||
    String(error).includes("RESTORE_SESSION_MARKER_FINALIZE_FAILED") ||
    String(error).includes("RESTORE_FORENSIC_RECOVERY_REQUIRED"),
  restoreBackupWithWorkspaceAuthority:
    apiMock.restoreBackupWithWorkspaceAuthority,
}));
vi.mock("sonner", () => ({ toast: toastMock }));
vi.mock("@/features/workspace/store", () => ({
  useWorkspaceStore: (
    sel: (s: { activeWorkspacePath: string | null }) => unknown,
  ) => sel({ activeWorkspacePath: storeMock.path }),
}));
vi.mock("@/features/editor/inlineAi/pendingGuard", () => ({
  guardInlineAiPending: () => guardMock.pending,
}));

import { useChatStopConfirmStore } from "@/application/lifecycle/chatStopConfirm";
import { registerActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import { BackupRestoreSection } from "./BackupRestoreSection";
import { takeNoticeLeftForReload } from "@/lib/noticeAfterReload";

beforeEach(() => {
  vi.clearAllMocks();
  storeMock.path = "/ws";
  guardMock.pending = false;
  apiMock.restoreBackupWithWorkspaceAuthority.mockResolvedValue(undefined);
});

const saveMessage =
  "前の保存の完了を確認できなかったため、復元しませんでした。少し待ってから、もう一度お試しください。";
const code = "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE";

describe("BackupRestoreSection", () => {
  it("復元の保存未決の案内を切替の案内の直後に日英で置く", () => {
    for (const { workspace } of [ja, en]) {
      const keys = Object.keys(workspace);
      expect(keys[keys.indexOf("switchBlockedBySave") + 1]).toBe(
        "restoreBlockedBySave",
      );
    }
    expect(ja.workspace.restoreBlockedBySave).toBe(saveMessage);
    expect(en.workspace.restoreBlockedBySave).toBe(
      "Nothing was restored because we couldn't confirm that the previous save had finished. Wait a moment, then try again.",
    );
  });

  it.each([
    "照合値あり",
    "照合値なし",
    "別の命令",
    "別の code",
    "同じ文",
    "timeout",
    "Native 発行後",
  ])("復元の拒否の案内と後始末：%s", async (scenario) => {
    const reload = vi
      .spyOn(window.location, "reload")
      .mockImplementation(() => {});
    const refused = scenario === "照合値あり" || scenario === "照合値なし";
    const bindingToken = "private-proof";
    const error = new IpcInvokeError(
      scenario === "別の命令" ? "restore_recovery_candidate" : "restore_backup",
      {
        code:
          scenario === "別の code"
            ? "UNKNOWN"
            : scenario === "timeout"
              ? "IPC_TIMEOUT"
              : scenario === "Native 発行後"
                ? "WORKSPACE_SWITCHING"
                : code,
        message: code,
        retryable: false,
        outcome: scenario === "timeout" ? "unknown" : "failed",
        details: scenario === "照合値なし" ? undefined : { bindingToken },
      },
    );
    useDebugLogStore.getState().clear();
    apiMock.restoreBackupWithWorkspaceAuthority.mockRejectedValueOnce(
      scenario === "同じ文" ? new Error(code) : error,
    );
    apiMock.listBackups.mockResolvedValue([
      { fileName: "backup.db", sizeBytes: 100, modifiedMs: 1, format: "db" },
    ]);
    render(<BackupRestoreSection />);
    fireEvent.click(await screen.findByRole("button", { name: "復元" }));
    fireEvent.click(screen.getByRole("button", { name: "全体を置換して復元" }));
    expect(await screen.findByRole("button", { name: "復元" })).toBeEnabled();
    expect(toastMock.error).toHaveBeenCalledExactlyOnceWith(
      refused ? saveMessage : "復元に失敗しました",
    );
    expect(apiMock.restoreBackupWithWorkspaceAuthority).toHaveBeenCalledTimes(
      1,
    );
    expect(apiMock.listBackups).toHaveBeenCalledTimes(1);
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(takeNoticeLeftForReload()).toBeNull();
    expect(document.body.innerHTML).not.toContain(bindingToken);
    if (refused) expect(useDebugLogStore.getState().entries).toHaveLength(0);
  });

  it("バックアップ一覧を表示し、各行に復元ボタンを出す", async () => {
    const fileName = "grimodex-20260707-120000.db";
    apiMock.listBackups.mockResolvedValue([
      {
        fileName,
        sizeBytes: 2_500_000,
        modifiedMs: 1,
        format: "db",
      },
    ]);
    render(<BackupRestoreSection />);
    await waitFor(() => expect(apiMock.listBackups).toHaveBeenCalled());
    await screen.findByText(/2\.4 MB/);
    expect(screen.getByRole("button", { name: "復元" })).toBeInTheDocument();
    expect(
      screen.getByTestId(`backup-restore-${encodeURIComponent(fileName)}`),
    ).toBeInTheDocument();
  });

  it("復元は 2 クリック確認後に fileName で restoreBackup を呼び reload する", async () => {
    const reloadSpy = vi
      .spyOn(window.location, "reload")
      .mockImplementation(() => {});
    apiMock.listBackups.mockResolvedValue([
      {
        fileName: "grimodex-A.db",
        sizeBytes: 100,
        modifiedMs: 1,
        format: "db",
      },
    ]);
    render(<BackupRestoreSection />);
    const btn = await screen.findByRole("button", { name: "復元" });

    // 1 クリック目: 確認モードに入るだけで復元しない。
    fireEvent.click(btn);
    expect(apiMock.restoreBackupWithWorkspaceAuthority).not.toHaveBeenCalled();
    const confirmBtn = await screen.findByRole("button", {
      name: "全体を置換して復元",
    });

    // 2 クリック目: 復元 → 成功トースト → reload。
    fireEvent.click(confirmBtn);
    await waitFor(() =>
      expect(apiMock.restoreBackupWithWorkspaceAuthority).toHaveBeenCalledWith(
        "grimodex-A.db",
      ),
    );
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled());
    // reload は WebGL の面を外した frame の後（rendererReload.ts）。
    await waitFor(() => expect(reloadSpy).toHaveBeenCalled());
  });

  it("gzip (.db.gz) バックアップも 2 クリックで復元できる", async () => {
    const reloadSpy = vi
      .spyOn(window.location, "reload")
      .mockImplementation(() => {});
    apiMock.listBackups.mockResolvedValue([
      {
        fileName: "grimodex-B.db.gz",
        sizeBytes: 100,
        modifiedMs: 1,
        format: "db.gz",
      },
    ]);
    render(<BackupRestoreSection />);
    fireEvent.click(await screen.findByRole("button", { name: "復元" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "全体を置換して復元" }),
    );
    await waitFor(() =>
      expect(apiMock.restoreBackupWithWorkspaceAuthority).toHaveBeenCalledWith(
        "grimodex-B.db.gz",
      ),
    );
    await waitFor(() => expect(reloadSpy).toHaveBeenCalled());
  });

  it("未対応形式は復元ボタンが disabled で restoreBackup を呼ばない", async () => {
    apiMock.listBackups.mockResolvedValue([
      {
        fileName: "grimodex-C.zip",
        sizeBytes: 100,
        modifiedMs: 1,
        format: "zip",
      },
    ]);
    render(<BackupRestoreSection />);
    const btn = await screen.findByRole("button", { name: "復元" });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(apiMock.restoreBackupWithWorkspaceAuthority).not.toHaveBeenCalled();
  });

  it("ワークスペース未オープン時は一覧を取得しない", async () => {
    storeMock.path = null;
    render(<BackupRestoreSection />);
    await screen.findByText("ワークスペースが開かれていません");
    expect(apiMock.listBackups).not.toHaveBeenCalled();
  });

  it("inline-AI ペンディング中は確認後も復元しない", async () => {
    guardMock.pending = true;
    apiMock.listBackups.mockResolvedValue([
      {
        fileName: "grimodex-A.db",
        sizeBytes: 100,
        modifiedMs: 1,
        format: "db",
      },
    ]);
    render(<BackupRestoreSection />);
    const btn = await screen.findByRole("button", { name: "復元" });
    fireEvent.click(btn); // 確認モードへ
    const confirmBtn = await screen.findByRole("button", {
      name: "全体を置換して復元",
    });
    fireEvent.click(confirmBtn); // guard がブロック
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "復元" })).toBeInTheDocument(),
    );
    expect(apiMock.restoreBackupWithWorkspaceAuthority).not.toHaveBeenCalled();
  });

  it("RESTORE_SESSION_LOST エラーでは reload して回復させる", async () => {
    const reloadSpy = vi
      .spyOn(window.location, "reload")
      .mockImplementation(() => {});
    // Tauri は AppError を文字列で reject する。
    apiMock.restoreBackupWithWorkspaceAuthority.mockRejectedValue(
      "RESTORE_SESSION_LOST: 復元DBを開けませんでした",
    );
    apiMock.listBackups.mockResolvedValue([
      {
        fileName: "grimodex-A.db",
        sizeBytes: 100,
        modifiedMs: 1,
        format: "db",
      },
    ]);
    render(<BackupRestoreSection />);
    fireEvent.click(await screen.findByRole("button", { name: "復元" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "全体を置換して復元" }),
    );
    await waitFor(() => expect(toastMock.error).toHaveBeenCalled());
    await waitFor(() => expect(reloadSpy).toHaveBeenCalled());
  });

  it("authority publication後のmarker finalize失敗でもreloadする", async () => {
    const reloadSpy = vi
      .spyOn(window.location, "reload")
      .mockImplementation(() => {});
    apiMock.restoreBackupWithWorkspaceAuthority.mockRejectedValue(
      "RESTORE_SESSION_MARKER_FINALIZE_FAILED: marker rename failed",
    );
    apiMock.listBackups.mockResolvedValue([
      {
        fileName: "grimodex-A.db",
        sizeBytes: 100,
        modifiedMs: 1,
        format: "db",
      },
    ]);
    render(<BackupRestoreSection />);
    fireEvent.click(await screen.findByRole("button", { name: "復元" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "全体を置換して復元" }),
    );
    await waitFor(() => expect(toastMock.error).toHaveBeenCalled());
    await waitFor(() => expect(reloadSpy).toHaveBeenCalled());
  });

  it("forensic recoveryでNative authorityが未公開の場合もreloadする", async () => {
    const reloadSpy = vi
      .spyOn(window.location, "reload")
      .mockImplementation(() => {});
    apiMock.restoreBackupWithWorkspaceAuthority.mockRejectedValue(
      "RESTORE_FORENSIC_RECOVERY_REQUIRED: live authority is unpublished",
    );
    apiMock.listBackups.mockResolvedValue([
      {
        fileName: "grimodex-A.db",
        sizeBytes: 100,
        modifiedMs: 1,
        format: "db",
      },
    ]);
    render(<BackupRestoreSection />);
    fireEvent.click(await screen.findByRole("button", { name: "復元" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "全体を置換して復元" }),
    );
    await waitFor(() => expect(toastMock.error).toHaveBeenCalled());
    await waitFor(() => expect(reloadSpy).toHaveBeenCalled());
  });

  it.each([
    ["復元DBの適用に失敗しました", "復元に失敗しました"],
    [
      "PANEL_WINDOWS_STILL_OPEN: panel close blocked",
      "別の窓を閉じられなかったため、復元しませんでした。別の窓の作業を終えて閉じてから、もう一度復元してください。",
    ],
  ])(
    "復元エラー %s の案内を出してセッションを維持する",
    async (error, message) => {
      const reloadSpy = vi
        .spyOn(window.location, "reload")
        .mockImplementation(() => {});
      apiMock.restoreBackupWithWorkspaceAuthority.mockRejectedValue(error);
      apiMock.listBackups.mockResolvedValue([
        {
          fileName: "grimodex-A.db",
          sizeBytes: 100,
          modifiedMs: 1,
          format: "db",
        },
      ]);
      render(<BackupRestoreSection />);
      fireEvent.click(await screen.findByRole("button", { name: "復元" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "全体を置換して復元" }),
      );
      await waitFor(() =>
        expect(toastMock.error).toHaveBeenCalledExactlyOnceWith(message),
      );
      // 復元ボタンが戻る（再試行可能）＝ reload していない。
      await screen.findByRole("button", { name: "復元" });
      expect(reloadSpy).not.toHaveBeenCalled();
    },
  );

  it("ほかのアプリが使っていて断られたら案内を添え、reload の後にも出せるように残す", async () => {
    const reloadSpy = vi
      .spyOn(window.location, "reload")
      .mockImplementation(() => {});
    window.sessionStorage.clear();
    apiMock.restoreBackupWithWorkspaceAuthority.mockRejectedValue(
      "RESTORE_FORENSIC_RECOVERY_REQUIRED: restore activated a replacement after failure (restore-database-in-use)",
    );
    apiMock.listBackups.mockResolvedValue([
      {
        fileName: "grimodex-A.db",
        sizeBytes: 100,
        modifiedMs: 1,
        format: "db",
      },
    ]);
    render(<BackupRestoreSection />);
    fireEvent.click(await screen.findByRole("button", { name: "復元" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "全体を置換して復元" }),
    );
    await waitFor(() => expect(reloadSpy).toHaveBeenCalled());

    const guidance = expect.stringContaining("別のアプリ");
    expect(toastMock.error).toHaveBeenCalledWith("復元に失敗しました", {
      description: guidance,
    });
    expect(takeNoticeLeftForReload()).toEqual({
      title: "復元に失敗しました",
      description: guidance,
    });
  });

  it.each([
    ["断ると復元を始めない", "断る"],
    ["了承すると止めてから復元する", "了承"],
    ["了承の直後に別の回が始まったら復元を始めない", "別の回"],
    ["未確定の差分がある時は、応答を止める確認を出さない", "差分"],
  ] as const)("生成中の応答があれば確認する: %s", async (_label, scenario) => {
    vi.spyOn(window.location, "reload").mockImplementation(() => {});
    const stop = vi.fn();
    let generation = 1;
    guardMock.pending = scenario === "差分";
    registerActiveTurnStopper({
      isActive: () => true,
      scope: () => ({ sessionId: "a", generation, hasOtherTurn: false }),
      stop,
    });
    try {
      apiMock.listBackups.mockResolvedValue([
        { fileName: "backup.db", sizeBytes: 100, modifiedMs: 1, format: "db" },
      ]);
      render(<BackupRestoreSection />);
      fireEvent.click(await screen.findByRole("button", { name: "復元" }));
      expect(useChatStopConfirmStore.getState().request).toBeNull();
      fireEvent.click(
        screen.getByRole("button", { name: "全体を置換して復元" }),
      );
      const request = useChatStopConfirmStore.getState().request;
      // 確認の窓が出る前の二度押しは、同じ答えを二重に待たない。
      fireEvent.click(screen.getByTestId("backup-restore-backup.db"));
      expect(
        apiMock.restoreBackupWithWorkspaceAuthority,
      ).not.toHaveBeenCalled();
      if (scenario === "差分") {
        expect(request).toBeNull();
        expect(stop).not.toHaveBeenCalled();
        return;
      }
      expect(request?.kind).toBe("restore");
      // まだ復元していないので、「復元中」とは出さない。
      expect(screen.getByTestId("backup-restore-backup.db")).toHaveTextContent(
        "全体を置換して復元",
      );
      act(() => request?.answer(scenario !== "断る"));
      if (scenario === "別の回") generation++;
      if (scenario === "了承") {
        await waitFor(() =>
          expect(
            apiMock.restoreBackupWithWorkspaceAuthority,
          ).toHaveBeenCalledExactlyOnceWith("backup.db"),
        );
        expect(stop).toHaveBeenCalledExactlyOnceWith("workspace_switch");
        return;
      }
      expect(await screen.findByRole("button", { name: "復元" })).toBeEnabled();
      expect(
        apiMock.restoreBackupWithWorkspaceAuthority,
      ).not.toHaveBeenCalled();
      expect(toastMock.error).not.toHaveBeenCalled();
      if (scenario === "断る") expect(stop).not.toHaveBeenCalled();
      // 始めなかった後も、押し直せばもう一度確認する。
      fireEvent.click(screen.getByRole("button", { name: "復元" }));
      fireEvent.click(
        screen.getByRole("button", { name: "全体を置換して復元" }),
      );
      const again = useChatStopConfirmStore.getState().request;
      expect(again?.kind).toBe("restore");
      act(() => again?.answer(false));
      expect(await screen.findByRole("button", { name: "復元" })).toBeEnabled();
    } finally {
      registerActiveTurnStopper({ isActive: () => false, stop: vi.fn() });
    }
  });
});

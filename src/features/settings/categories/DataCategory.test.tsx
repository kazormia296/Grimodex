// @vitest-environment happy-dom
import type { ReactNode } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { toast } from "sonner";
import { prepareCodexExport } from "../exportUtils";
import { DataCategory } from "./DataCategory";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

const chatMock = vi.hoisted(() => ({
  clearProjectChatHistory: vi.fn(async () => {}),
}));
const interruption = vi.hoisted(() => ({ enabled: false, read: vi.fn() }));
vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return interruption.enabled;
  },
}));
vi.mock("@/lib/agentRunResumeApi", () => ({
  invokeAgentRunInterruptedStatus: interruption.read,
}));
vi.mock("@/features/chat/chatApi", () => ({
  listSessions: async () => [{ id: "chat-1" }],
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/lib/tauri", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("@/features/workspace/store", () => ({
  useWorkspaceStore: (
    selector: (state: { activeWorkspacePath: string }) => unknown,
  ) => selector({ activeWorkspacePath: "/workspace" }),
}));
vi.mock("@/features/chat/chatStore", () => ({
  useChatStore: Object.assign(
    (selector: (state: typeof chatMock) => unknown) => selector(chatMock),
    { getState: () => ({ chatScope: "project" }) },
  ),
}));
vi.mock("@/features/codex/mentionRescanQueue", () => ({
  enqueueRescan: vi.fn(),
  useRescanStore: (
    selector: (state: {
      isRunning: boolean;
      progress: number;
      total: number;
    }) => unknown,
  ) => selector({ isRunning: false, progress: 0, total: 0 }),
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "project-1",
}));
vi.mock("../dataApi", () => ({
  getProjectDataStats: vi.fn(async () => ({ sceneCount: 0, totalChars: 0 })),
}));
vi.mock("../exportUtils", () => ({
  exportCodexJson: vi.fn(async () => "{}"),
  prepareCodexExport: vi.fn(),
}));
vi.mock("../components/SettingSection", () => ({
  SettingSection: ({ children }: { children: ReactNode }) => (
    <section>{children}</section>
  ),
}));
vi.mock("../components/SettingRow", () => ({
  SettingRow: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../components/SettingToggle", () => ({
  SettingToggle: () => null,
}));
vi.mock("../components/SettingSlider", () => ({
  SettingSlider: () => null,
}));
vi.mock("@/features/workspace/IntegrityCheckDialog", () => ({
  IntegrityCheckSection: () => null,
}));
vi.mock("./SemanticIndexSection", () => ({
  SemanticIndexSection: () => null,
}));
vi.mock("./BackupRestoreSection", () => ({
  BackupRestoreSection: () => null,
}));
vi.mock("@/features/external-mount/components/MountListDialog", () => ({
  MountListDialog: () => null,
}));
// The real `PROFILE_ACTIVATION_UI_ENABLED` (false): the activation item's
// chunk must never be requested (DA-2 ST3, DR-DA2-32).
const activationItemRequests = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/features/profile-egress/ProfileActivationSettingsSection", () => {
  activationItemRequests.count += 1;
  return { default: () => <div data-testid="profile-activation-settings" /> };
});
vi.mock("@/runtime/runtimeCapabilitiesContext", () => ({
  CapabilityGate: ({ children }: { children: ReactNode }) => children,
}));

describe("Codex JSON の出力", () => {
  const result = {
    json: '[{"id":"a"}]',
    count: 1,
    unreadable: [{ id: "b", name: "別項目" }],
    isCurrent: () => true,
  };

  let filename: string | undefined;
  beforeEach(() => {
    vi.clearAllMocks();
    filename = undefined;
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      filename = this.download;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function startExport(data = result) {
    vi.mocked(prepareCodexExport).mockResolvedValueOnce(data);
    render(<DataCategory />);
    await act(async () => fireEvent.click(screen.getByText("Codex JSON")));
  }

  it("読めない別名の項目があっても、全件を確認なしで保存し、項目の名前を知らせる", async () => {
    await startExport();
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
    expect(filename).toBe("codex.json");
    expect(toast.success).toHaveBeenCalledWith("settings.data.exportSuccess");
    expect(toast.warning).toHaveBeenCalledWith(
      "settings.data.exportUnreadableAliases",
      expect.objectContaining({ description: "別項目" }),
    );
  });

  it("全件の別名が読めれば、知らせを出さない", async () => {
    await startExport({ ...result, unreadable: [] });
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("保存の前に作品が切り替わった場合は保存しない", async () => {
    await startExport({ ...result, isCurrent: () => false });
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("settings.data.exportFail");
  });
});

describe("DataCategory profile activation item (DA-2 ST3)", () => {
  it("creates no element and requests no chunk while the constant is off", async () => {
    render(<DataCategory />);
    await act(async () => {});
    expect(screen.queryByTestId("profile-activation-settings")).toBeNull();
    expect(activationItemRequests.count).toBe(0);
  });
});

describe("DataCategory Chat history lifecycle admission", () => {
  // 中断した実行の確かめは最初に使う時に読み込む。その時間を、文言を待つ時間に入れない。
  beforeAll(async () => {
    await import("@/application/chat/agentRunInterruptionGate");
  }, 60_000);

  beforeEach(() => {
    _resetQuiescenceLeasesForTests();
    vi.clearAllMocks();
  });

  afterEach(() => {
    _resetQuiescenceLeasesForTests();
    interruption.enabled = false;
    publishCurrentProjectId(null);
    setCurrentWorkspaceIdentity(null);
  });

  it("disables the clear action while a destructive lifecycle is active", async () => {
    render(<DataCategory />);
    const button = screen.getByTestId("clear-chat-history-button");
    expect(button).toBeEnabled();

    let lease!: ReturnType<typeof acquireQuiescenceLease>;
    act(() => {
      lease = acquireQuiescenceLease("project-load");
    });

    await waitFor(() => expect(button).toBeDisabled());
    expect(chatMock.clearProjectChatHistory).not.toHaveBeenCalled();

    act(() => lease.release());
    await waitFor(() => expect(button).toBeEnabled());
  });

  it.each(["unavailable", "error"])(
    "全チャット履歴の削除は状態を確かめられない場合も注記する（%s）",
    async (status) => {
      interruption.enabled = true;
      interruption.read.mockResolvedValue(status);
      publishCurrentProjectId("project-1");
      setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
      render(<DataCategory />);
      const button = screen.getByTestId("clear-chat-history-button");
      fireEvent.click(button);
      await waitFor(() =>
        expect(button).toHaveTextContent(
          "settings.data.clearChatConfirm 中断した実行がある場合は、それも残しません。",
        ),
      );
      expect(chatMock.clearProjectChatHistory).not.toHaveBeenCalled();
      await act(async () => fireEvent.click(button));
      expect(chatMock.clearProjectChatHistory).toHaveBeenCalledExactlyOnceWith(
        "project-1",
      );
    },
  );

  it.each([false, true])(
    "全チャット履歴削除の確認後にプロジェクトが変わった場合は中止する（切替=%s）",
    async (switchProject) => {
      interruption.enabled = true;
      interruption.read.mockResolvedValue({ phase: "waiting_for_save_replay" });
      publishCurrentProjectId("project-1");
      setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
      render(<DataCategory />);
      const button = screen.getByTestId("clear-chat-history-button");
      fireEvent.click(button);
      await waitFor(() =>
        expect(button).toHaveTextContent(
          "settings.data.clearChatConfirm 中断した実行は残しません。",
        ),
      );
      expect(chatMock.clearProjectChatHistory).not.toHaveBeenCalled();
      if (switchProject) publishCurrentProjectId("project-2");
      await act(async () => fireEvent.click(button));
      if (switchProject)
        expect(chatMock.clearProjectChatHistory).not.toHaveBeenCalled();
      else
        expect(
          chatMock.clearProjectChatHistory,
        ).toHaveBeenCalledExactlyOnceWith("project-1");
    },
  );
});

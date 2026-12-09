import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { switchRefusedError } from "@/application/lifecycle/quiescenceCoordinator";
import { _resetSwitchBlockedNoticeForTests } from "@/application/lifecycle/switchBlockedNotice";
import { registerQuiescenceParticipant } from "@/application/lifecycle/quiescenceParticipants";
import { saveTextFile } from "@/lib/exportFile";
import i18next from "@/lib/i18n";
import { runProjectLoadWithFailureToast } from "./projectLoadFailure";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), dismiss: vi.fn() } }));
vi.mock("@/lib/exportFile", () => ({ saveTextFile: vi.fn() }));

const noticeIdPattern = /^switch-blocked-by-unsaved:\d+$/;
const toastError = vi.mocked(toast.error);
const toastDismiss = vi.mocked(toast.dismiss);
const exportFile = vi.mocked(saveTextFile);
const draft = { title: "未保存の題" };
let unregister: () => void;

describe("作品の切替失敗", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    _resetSwitchBlockedNoticeForTests();
    exportFile.mockResolvedValue("/tmp/recovery.json");
    unregister = registerQuiescenceParticipant({
      id: "project-test-title",
      flush: async () => {},
      recovery: () => draft,
      discard: () => unregister(),
    });
  });

  afterEach(() => unregister());

  it("未保存分を書き出して破棄し、元の作品切替を再実行する", async () => {
    const order: string[] = [];
    const load = vi
      .fn(async () => {
        order.push("再試行");
      })
      .mockRejectedValueOnce(switchRefusedError());
    toastDismiss.mockImplementation((id) => {
      order.push("通知を消す");
      return id ?? "";
    });
    exportFile.mockImplementationOnce(async () => {
      order.push("書き出し完了");
      return "/tmp/recovery.json";
    });
    const unregisterDraft = unregister;
    unregister = () => {
      order.push("破棄");
      unregisterDraft();
    };
    await runProjectLoadWithFailureToast(load);

    expect(toastDismiss).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledExactlyOnceWith(
      i18next.t("project.switchFailed"),
      {
        id: expect.stringMatching(noticeIdPattern),
        duration: Infinity,
        action: {
          label: i18next.t("closeSaveFailure.switchExportDiscard"),
          onClick: expect.any(Function),
        },
      },
    );
    const noticeId = toastError.mock.lastCall?.[1]?.id;
    const action = toastError.mock.lastCall?.[1]?.action;
    if (
      !action ||
      typeof action !== "object" ||
      !("onClick" in action) ||
      typeof action.onClick !== "function"
    ) {
      throw new Error("切替通知に操作がありません");
    }
    Reflect.apply(action.onClick, action, []);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));

    expect(order).toEqual(["書き出し完了", "破棄", "通知を消す", "再試行"]);
    expect(toastDismiss.mock.calls).toEqual([[noticeId]]);
    expect(exportFile).toHaveBeenCalledOnce();
    expect(JSON.parse(exportFile.mock.calls[0][2]).participants).toEqual([
      draft,
    ]);
    expect(toastError).toHaveBeenCalledOnce();
  });

  it("静止以外の失敗は従来のメッセージだけを出す", async () => {
    const load = vi.fn().mockRejectedValue(new Error("作品の読み込み失敗"));

    await runProjectLoadWithFailureToast(load);

    expect(toastError).toHaveBeenCalledExactlyOnceWith(
      i18next.t("project.switchFailed"),
    );
    expect(toastDismiss).not.toHaveBeenCalled();
    expect(exportFile).not.toHaveBeenCalled();
  });

  it("次の試みの知らせは前の知らせと別の id を使い、前の id だけを消す", async () => {
    // sonner の dismiss(id) は次のフレームで届くので、同じ id だと速く失敗した新しい知らせが消える。
    const load = vi.fn().mockRejectedValue(switchRefusedError());

    await runProjectLoadWithFailureToast(load);
    await runProjectLoadWithFailureToast(load);

    const ids = toastError.mock.calls.map(([, options]) => options?.id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(toastDismiss).toHaveBeenCalledExactlyOnceWith(ids[0]);
  });
});

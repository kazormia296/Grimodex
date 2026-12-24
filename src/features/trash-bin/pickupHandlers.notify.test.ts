/**
 * `notifyRestoreOutcome`：復元の結果の知らせ。
 * Native が「AI から除外（hidden）」に倒して戻した時（DR-M2R-19）は専用の知らせを出し、
 * ほかの戻せなかった紐づけは今までの汎用の警告に残す。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const toasts = vi.hoisted(() => ({
  error: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: toasts }));
vi.mock("@/lib/i18n", () => ({
  default: { t: (key: string) => key },
}));

import { notifyRestoreOutcome } from "./pickupHandlers";

beforeEach(() => {
  toasts.error.mockReset();
  toasts.warning.mockReset();
  toasts.success.mockReset();
});

describe("notifyRestoreOutcome", () => {
  it("戻せなかった物が無ければ成功を知らせる", () => {
    notifyRestoreOutcome({ ok: true, newId: "n", brokenLinks: [] });
    expect(toasts.success).toHaveBeenCalledWith("trashBin.pickupSuccess");
    expect(toasts.warning).not.toHaveBeenCalled();
  });

  it("項目全体を hidden にして戻した時は、専用の警告だけを出す（成功とは言わない）", () => {
    notifyRestoreOutcome({
      ok: true,
      newId: "n",
      brokenLinks: ["entryHidden"],
    });
    expect(toasts.warning).toHaveBeenCalledTimes(1);
    expect(toasts.warning).toHaveBeenCalledWith(
      "trashBin.restoredHiddenWarning",
    );
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("フェーズを hidden にして戻した時も、専用の警告を出す", () => {
    notifyRestoreOutcome({
      ok: true,
      newId: "n",
      brokenLinks: ["phaseHidden"],
    });
    expect(toasts.warning).toHaveBeenCalledWith(
      "trashBin.restoredHiddenWarning",
    );
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("hidden に倒した知らせと、ほかの戻せなかった紐づけは別々に知らせる", () => {
    notifyRestoreOutcome({
      ok: true,
      newId: "n",
      brokenLinks: ["entryHidden", "phases", "phaseAnchor"],
    });
    expect(toasts.warning).toHaveBeenCalledWith(
      "trashBin.restoredHiddenWarning",
    );
    expect(toasts.warning).toHaveBeenCalledWith(
      "trashBin.brokenLinkWarning (phases, phaseAnchor)",
    );
    expect(toasts.warning).toHaveBeenCalledTimes(2);
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("hidden に倒していない紐づけの欠けは、今までの汎用の警告のまま", () => {
    notifyRestoreOutcome({
      ok: true,
      newId: "n",
      brokenLinks: ["parent", "phaseAnchor"],
    });
    expect(toasts.warning).toHaveBeenCalledTimes(1);
    expect(toasts.warning).toHaveBeenCalledWith(
      "trashBin.brokenLinkWarning (parent, phaseAnchor)",
    );
  });

  it("紐づけの控えについて専用の文で一度だけ知らせる", () => {
    notifyRestoreOutcome({
      ok: true,
      newId: "n",
      brokenLinks: ["linksNotSaved", "entryHidden", "linksNotSaved", "parent"],
    });
    expect(toasts.warning.mock.calls).toEqual([
      ["trashBin.linksNotSaved"],
      ["trashBin.restoredHiddenWarning"],
      ["trashBin.brokenLinkWarning (parent)"],
    ]);
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("失敗はエラーとして知らせる", () => {
    notifyRestoreOutcome({ ok: false, reason: "rejected", message: "x" });
    expect(toasts.error).toHaveBeenCalledWith("trashBin.pickupFailed: x");
  });
});

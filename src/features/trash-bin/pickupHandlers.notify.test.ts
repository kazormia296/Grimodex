import { beforeEach, describe, expect, it, vi } from "vitest";
import i18next from "@/lib/i18n";
import { notifyRestoreOutcome } from "./pickupHandlers";

const toasts = vi.hoisted(() => ({
  error: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: toasts }));

beforeEach(async () => {
  vi.clearAllMocks();
  await i18next.changeLanguage("ja");
});

function expectNotices(brokenLinks: string[], ...warnings: string[]) {
  notifyRestoreOutcome({ ok: true, newId: "n", brokenLinks });
  expect(toasts.success).toHaveBeenCalledExactlyOnceWith(
    i18next.t("trashBin.pickupSuccess"),
  );
  expect(toasts.warning.mock.calls).toEqual(warnings.map((text) => [text]));
  if (warnings.length)
    expect(toasts.success).toHaveBeenCalledBefore(toasts.warning);
}

describe("notifyRestoreOutcome", () => {
  it("すべて復元した時は成功だけを知らせる", () => {
    expectNotices([]);
  });

  it.each(["entryHidden", "phaseHidden"])(
    "%s の設定を専用の文で知らせる",
    (key) => {
      expectNotices([key], i18next.t("trashBin.restoredHiddenWarning"));
    },
  );

  it("設定の注意と各欄の件数を別々に知らせる", () => {
    expectNotices(
      ["entryHidden", "phases", "phaseAnchor"],
      i18next.t("trashBin.restoredHiddenWarning"),
      "フェーズ 1 件は、控えを読み取れなかったため戻していません\nアンカーシーン 1 件は、相手が見つからなかったため戻していません",
    );
  });

  it("同じ理由の欄は画面の呼び名と件数でまとめる", () => {
    expectNotices(
      ["parent", "phaseAnchor", "phaseAnchor", "sourceChatMessage"],
      "親エントリ 1 件、アンカーシーン 2 件、チャットメッセージ 1 件は、相手が見つからなかったため戻していません",
    );
  });

  it("場面の欄の読み取りと参照先を区別する", () => {
    expectNotices(
      [
        "chronicle",
        "aliases",
        "stickies",
        "folder",
        "povCharacter",
        "location",
      ],
      "作中日付 1 件、別名 1 件、付箋 1 件は、控えを読み取れなかったため戻していません\nフォルダ 1 件、視点人物 1 件、場所 1 件は、相手が見つからなかったため戻していません",
    );
  });

  it("章の親はフォルダとして知らせる", () => {
    notifyRestoreOutcome(
      { ok: true, newId: "n", brokenLinks: ["parent"] },
      "grid-chapter",
    );
    expect(toasts.warning).toHaveBeenCalledExactlyOnceWith(
      "フォルダ 1 件は、相手が見つからなかったため戻していません",
    );
  });

  it("カテゴリ・シーン・ボード・伏線とフィールドも件数で知らせる", () => {
    expectNotices(
      ["category", "scene", "payoffScene", "board", "phaseValues", "setups"],
      "カテゴリ 1 件、シーン 1 件、回収シーン 1 件は、相手が見つからなかったため戻していません\nボード 1 件、フィールドの値 1 件は戻していません\n仕込みシーン 1 件は、控えがないため戻していません",
    );
  });

  it("作中日付と別名を英語で知らせる", async () => {
    await i18next.changeLanguage("en");
    expectNotices(
      ["chronicle", "aliases"],
      "Not restored because the saved data could not be read: Story date: 1, Aliases: 1.",
    );
  });

  it("紐づけと設定の専用の文を一度ずつ出し、未知の欄も知らせる", () => {
    expectNotices(
      [
        "linksNotSaved",
        "entryHidden",
        "linksNotSaved",
        "parent",
        "phaseHidden",
        "future",
      ],
      i18next.t("trashBin.linksNotSaved"),
      i18next.t("trashBin.restoredHiddenWarning"),
      "親エントリ 1 件は、相手が見つからなかったため戻していません",
      `${i18next.t("trashBin.brokenLinkWarning")} (future)`,
    );
  });

  it("失敗はエラーだけで知らせる", () => {
    notifyRestoreOutcome({ ok: false, reason: "rejected", message: "x" });
    expect(toasts.error).toHaveBeenCalledWith("復元に失敗しました: x");
    expect(toasts.success).not.toHaveBeenCalled();
    expect(toasts.warning).not.toHaveBeenCalled();
  });
});

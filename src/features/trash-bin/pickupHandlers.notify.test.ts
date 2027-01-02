import { beforeEach, describe, expect, it, vi } from "vitest";
import { LINK_KINDS, LINK_REASONS } from "../../../electron/shared/ipcContract";
import i18next from "@/lib/i18n";
import { notifyRestoreOutcome } from "./pickupHandlers";
import { LINE_BREAKS } from "./restoreLinks";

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
  expect(toasts.warning.mock.calls.map(([text]) => text)).toEqual(warnings);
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
      "フェーズ 1 件は、控えを読み取れなかったため戻していません\nアンカーシーン 1 件は、相手が見つからないため戻していません",
    );
  });

  it("同じ理由の欄は画面の呼び名と件数でまとめる", () => {
    expectNotices(
      ["parent", "phaseAnchor", "phaseAnchor", "sourceChatMessage"],
      "親エントリ 1 件、アンカーシーン 2 件、チャットメッセージ 1 件は、相手が見つからないため戻していません",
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
      "作中日付 1 件、別名 1 件、付箋 1 件は、控えを読み取れなかったため戻していません\nフォルダ 1 件、視点 1 件、場所 1 件は、相手が見つからないため戻していません",
    );
  });

  it("章の親はフォルダとして知らせる", () => {
    notifyRestoreOutcome(
      { ok: true, newId: "n", brokenLinks: ["parent"] },
      "grid-chapter",
    );
    expect(toasts.warning).toHaveBeenCalledExactlyOnceWith(
      "フォルダ 1 件は、相手が見つからないため戻していません",
      LINE_BREAKS,
    );
  });

  it("カテゴリ・シーン・ボードとフィールドも件数で知らせる", () => {
    expectNotices(
      ["category", "scene", "payoffScene", "board", "phaseValues"],
      "タイプ 1 件、シーン 1 件、回収シーン 1 件は、相手が見つからないため戻していません\nボード 1 件、フェーズのフィールドの値 1 件は戻していません",
    );
  });

  it("相手の復元を待つピンは件数と一緒に一度だけ知らせる", () => {
    notifyRestoreOutcome({
      ok: true,
      newId: "n",
      brokenLinks: [],
      skippedLinks: [
        { kind: "scenePin", reason: "pending", count: 1 },
        { kind: "scenePin", reason: "pending", count: 2 },
      ],
    });
    expect(toasts.warning).toHaveBeenCalledExactlyOnceWith(
      "シーンのピン 3 件：相手はゴミ箱にあります。相手を復元した時に結びます",
      LINE_BREAKS,
    );
  });

  it("理由の行は件数の多い順に並べる", () => {
    notifyRestoreOutcome({
      ok: true,
      newId: "n",
      brokenLinks: ["board", "stickies", "stickies"],
      skippedLinks: [
        { kind: "setups", reason: "notSaved", count: 2 },
        { kind: "label", reason: "notSaved", count: 3 },
      ],
    });
    expect(toasts.warning).toHaveBeenCalledExactlyOnceWith(
      "Setup 2 件、ラベル 3 件は、控えがないため戻していません\n付箋 2 件は、控えを読み取れなかったため戻していません\nボード 1 件は戻していません",
      LINE_BREAKS,
    );
  });

  it("作中日付と別名を英語で知らせる", async () => {
    await i18next.changeLanguage("en");
    expectNotices(
      ["chronicle", "aliases"],
      "Not restored because the saved data could not be read: Story date: 1, Aliases: 1.",
    );
  });

  it("元の項目の設定に合わせて除外にした時は、その理由の文を出す", () => {
    expectNotices(
      ["entryExcluded"],
      i18next.t("trashBin.restoredExcludedWarning"),
    );
    expect(i18next.t("trashBin.restoredExcludedWarning")).toBe(
      "同じ項目の今の設定に合わせて、「AI から除外」の設定で復元しました。内容を確認してください",
    );
  });

  it("欄と紐づけの控えの読み取りは 1 行にまとめ、結ばなかった分も知らせる", () => {
    notifyRestoreOutcome({
      ok: true,
      newId: "n",
      brokenLinks: ["aliases"],
      skippedLinks: [
        { kind: "tag", reason: "unreadable", count: 2 },
        { kind: "spotlight", reason: "withheld", count: 1 },
        { kind: "anchor", reason: "withheld", count: 1 },
      ],
    });
    expect(toasts.warning).toHaveBeenCalledExactlyOnceWith(
      "別名 1 件、タグ 2 件は、控えを読み取れなかったため戻していません\nSpotlight 1 件、会話の起点 1 件は、コンテキストの設定に合わせるため戻していません",
      LINE_BREAKS,
    );
  });

  it.each(["ja", "en"])(
    "紐づけの種類と理由のすべてに文がある (%s)",
    async (l) => {
      await i18next.changeLanguage(l);
      for (const kind of LINK_KINDS)
        expect(i18next.exists(`trashBin.linkKinds.${kind}`), kind).toBe(true);
      for (const reason of LINK_REASONS)
        expect(i18next.exists(`trashBin.linkReasons.${reason}`), reason).toBe(
          true,
        );
    },
  );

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
      "親エントリ 1 件は、相手が見つからないため戻していません",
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

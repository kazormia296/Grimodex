import { afterEach, describe, expect, it, vi } from "vitest";
import i18next from "@/lib/i18n";
import {
  GridBeatWriteRejected,
  type GridBeatWriteReason,
} from "./addUnplacedBeatFromGrid";
import {
  gridBeatWriteNoticeKind,
  withGridBeatWriteNotice,
} from "./gridBeatWriteNotice";

const { toastError, toastInfo } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: { error: toastError, info: toastInfo },
}));

// 下書き（問412 で承認された文言）と同じ文。文言を変えたら、ここも変える。
const JA = {
  changedElsewhere:
    "他の窓や別の操作で Beat が変わったか見つからないため、保存しませんでした。シーンを開き直してから、もう一度お試しください。",
  placed: "この Beat は本文に配置されているため、ここでは変更できません。",
  sceneUnavailable:
    "このシーンは見つからないか、アーカイブされているため、Beat を保存できませんでした。",
  dataUnreadable:
    "保存データを読めなかったため、Beat を保存できませんでした。もう一度お試しください。",
  generic: "エラーが発生しました",
};

const EN = {
  changedElsewhere:
    "The Beat was changed in another window or by another action, or could not be found, so it was not saved. Reopen the scene and try again.",
  placed:
    "This Beat is already placed in the scene body, so it cannot be changed here.",
  sceneUnavailable:
    "This scene was not found or is archived, so the Beat was not saved.",
  dataUnreadable:
    "The saved data could not be read, so the Beat was not saved. Please try again.",
};

afterEach(async () => {
  toastError.mockReset();
  toastInfo.mockReset();
  await i18next.changeLanguage("ja");
});

describe("gridBeatWriteNoticeKind（理由と文の種類の対応）", () => {
  it.each([
    ["stale-base", "changedElsewhere"],
    ["changed", "changedElsewhere"],
    ["missing", "changedElsewhere"],
    ["duplicate", "changedElsewhere"],
    ["id-conflict", "changedElsewhere"],
    ["target-changed", "changedElsewhere"],
    ["placed", "placed"],
    ["missing-scene", "sceneUnavailable"],
    ["not-scene", "sceneUnavailable"],
    ["archived", "sceneUnavailable"],
    ["invalid-beats", "dataUnreadable"],
    ["invalid-content", "dataUnreadable"],
    ["invalid-operation", "dataUnreadable"],
    ["missing-binding", "generic"],
    ["some-future-reason", "generic"],
  ])("理由 %s は %s の文になる", (reason, kind) => {
    // 型の外の理由は、実行時にだけ来うる。その時も generic になることを見る。
    expect(
      gridBeatWriteNoticeKind(
        new GridBeatWriteRejected(reason as GridBeatWriteReason),
      ),
    ).toBe(kind);
  });

  it("拒まれた書込みでない失敗（IPC の時間切れなど）は文を出さない（null）", () => {
    expect(
      gridBeatWriteNoticeKind(
        new Error("IPC timeout after 30000ms: tree_node_patch"),
      ),
    ).toBeNull();
    expect(gridBeatWriteNoticeKind("disk full")).toBeNull();
  });
});

describe("withGridBeatWriteNotice", () => {
  it("成功した書込みは値をそのまま返し、文を出さない", async () => {
    await expect(withGridBeatWriteNotice("s1", async () => 42)).resolves.toBe(
      42,
    );
    expect(toastError).not.toHaveBeenCalled();
    expect(toastInfo).not.toHaveBeenCalled();
  });

  // 四つの文は、どれも保存されなかったことを伝えるので error。表示は 8000 ms（読み切れる時間）。
  it.each([
    ["changed", JA.changedElsewhere],
    ["target-changed", JA.changedElsewhere],
    ["placed", JA.placed],
    ["archived", JA.sceneUnavailable],
    ["invalid-content", JA.dataUnreadable],
    ["missing-binding", JA.generic],
  ] as const)(
    "理由 %s は error の文「%s」を 8000 ms で出す",
    async (reason, text) => {
      const error = new GridBeatWriteRejected(reason);
      await expect(
        withGridBeatWriteNotice("s1", () => Promise.reject(error)),
      ).rejects.toBe(error);
      expect(toastError).toHaveBeenCalledWith(text, {
        id: "grid-write-rejected:s1",
        duration: 8000,
      });
      expect(toastInfo).not.toHaveBeenCalled();
    },
  );

  it("同じシーンの文は同じ id で出す（表示中の文を差し替える）。別のシーンは別の id", async () => {
    await withGridBeatWriteNotice("s1", () =>
      Promise.reject(new GridBeatWriteRejected("changed")),
    ).catch(() => undefined);
    await withGridBeatWriteNotice("s2", () =>
      Promise.reject(new GridBeatWriteRejected("changed")),
    ).catch(() => undefined);
    expect(toastError.mock.calls.map((call) => call[1])).toEqual([
      { id: "grid-write-rejected:s1", duration: 8000 },
      { id: "grid-write-rejected:s2", duration: 8000 },
    ]);
  });

  it("拒まれた書込みでない失敗は、同じ例外を投げ直すだけで文を出さない", async () => {
    const error = new Error("IPC timeout after 30000ms: tree_node_patch");
    await expect(
      withGridBeatWriteNotice("s1", () => Promise.reject(error)),
    ).rejects.toBe(error);
    expect(toastError).not.toHaveBeenCalled();
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it("英語の画面では英語の文を出す", async () => {
    await i18next.changeLanguage("en");
    await withGridBeatWriteNotice("s1", () =>
      Promise.reject(new GridBeatWriteRejected("placed")),
    ).catch(() => undefined);
    await withGridBeatWriteNotice("s1", () =>
      Promise.reject(new GridBeatWriteRejected("changed")),
    ).catch(() => undefined);
    expect(toastError).toHaveBeenCalledWith(EN.placed, {
      id: "grid-write-rejected:s1",
      duration: 8000,
    });
    expect(toastError).toHaveBeenCalledWith(EN.changedElsewhere, {
      id: "grid-write-rejected:s1",
      duration: 8000,
    });
    expect(toastInfo).not.toHaveBeenCalled();
  });

  // 文の表示で例外が出ても、書込みの本来の例外を投げ直す（置き換えない）。
  it("文を出す時の例外は、書込みの本来の例外を置き換えない", async () => {
    toastError.mockImplementationOnce(() => {
      throw new Error("表示の失敗");
    });
    const error = new GridBeatWriteRejected("changed");
    await expect(
      withGridBeatWriteNotice("s1", () => Promise.reject(error)),
    ).rejects.toBe(error);
  });
});

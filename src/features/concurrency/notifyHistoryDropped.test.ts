import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import type { HistoryCommand } from "@/store/globalHistoryStore";
import {
  HISTORY_DROPPED_TOAST_ID,
  notifyHistoryDropped,
} from "./notifyHistoryDropped";

const command = (label: string): HistoryCommand => ({
  kind: "foreshadow",
  label,
  undo: async () => {},
  redo: async () => {},
});

describe("notifyHistoryDropped", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await i18next.changeLanguage("ja");
  });

  it.each([
    ["ja", "後から別の変更があったため、「伏線更新」を履歴から外しました。"],
    [
      "en",
      "Removed “伏線更新” from history because the content was changed afterwards.",
    ],
  ])("%s の文に操作の名を入れる", async (language, message) => {
    await i18next.changeLanguage(language);
    const warning = vi.spyOn(toast, "warning");
    notifyHistoryDropped(command("伏線更新"));
    expect(warning).toHaveBeenCalledExactlyOnceWith(message, {
      id: HISTORY_DROPPED_TOAST_ID,
    });
  });

  it("名の無い段には、名前なしの文を使う", async () => {
    await i18next.changeLanguage("ja");
    const warning = vi.spyOn(toast, "warning");
    notifyHistoryDropped(command("  "));
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      "後から別の変更があったため、この操作は履歴から外しました。",
      { id: HISTORY_DROPPED_TOAST_ID },
    );
  });
});

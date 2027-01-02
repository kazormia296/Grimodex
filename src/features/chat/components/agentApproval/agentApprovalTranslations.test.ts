import i18next from "@/lib/i18n";
import { beforeAll, describe, expect, it } from "vitest";
import { ensureAgentApprovalTranslations } from "./agentApprovalTranslations";

const GATE = "chat.agentApproval.gate";

/**
 * 承認ゲートが tool_result として AI に返す固定の文。道具の記録の結果欄として、作者の画面にも出る。
 * 再開した回の固定結果（実行済み・失敗・使えない結果）は、既存の 2 つ（拒否・未実行）と
 * 同じ「書き換え」の語でそろえる。pending は、承認を待つ間に先へ進める時に返す。
 */
const ADDED = {
  ja: {
    alreadyExecuted:
      "この書き換えは実行済みです。内容は作品に反映されています。同じ書き換えをもう一度提案しないでください。",
    executionFailed:
      "この書き換えは失敗し、反映されていません。必要なら、もう一度提案してください。",
    staleResult:
      "この結果は、元の内容が変更されたため使えません。必要なら、もう一度調べてください。",
    pending:
      "この書き換えは作者の承認待ちで、まだ実行されていません。同じ書き換えをもう一度出してはいけません。この結果に依らない手順を先に進めてください。結果は後で知らせます。",
  },
  en: {
    alreadyExecuted:
      "This change was already applied and is reflected in the work. Do not propose the same change again.",
    executionFailed:
      "This change failed and was not applied. If it is still needed, propose it again.",
    staleResult:
      "This result is no longer valid because its source changed. If it is still needed, look it up again.",
    pending:
      "This change is awaiting the author's approval and has not been applied yet. Do not propose the same change again. Proceed with steps that do not depend on this result. You will be notified of the result later.",
  },
} as const;

const EXISTING_KEYS = [
  "notChecked",
  "notExecuted",
  "notOpened",
  "rejected",
  "tooLarge",
];

function gateBundle(language: "ja" | "en"): Record<string, unknown> {
  const bundle = i18next.getResourceBundle(language, "translation") as {
    chat?: { agentApproval?: { gate?: Record<string, unknown> } };
  };
  return bundle.chat?.agentApproval?.gate ?? {};
}

describe("承認ゲートの固定の文言", () => {
  beforeAll(() => {
    ensureAgentApprovalTranslations();
  });

  it.each([
    ["ja", "保護された項目", "AI の項目"],
    ["en", "Protected fields", "AI fields"],
  ])("%s：更新欄の見出しを登録する", (language, protectedFields, aiFields) => {
    const t = i18next.getFixedT(language);
    expect(t("chat.agentApproval.owner.protected")).toBe(protectedFields);
    expect(t("chat.agentApproval.owner.ai")).toBe(aiFields);
  });

  it.each(["ja", "en"] as const)(
    "%s：実行済み・失敗・使えない結果の文を、key ごとに登録する",
    (language) => {
      const t = i18next.getFixedT(language);
      for (const [key, text] of Object.entries(ADDED[language])) {
        expect(t(`${GATE}.${key}`)).toBe(text);
      }
    },
  );

  const updates = {
    eventFieldLocked: "この出来事には、AI からは変えられない項目がある。",
    eventNoChange: "変更する項目がなかった。",
  };

  it("承認の結果を言語ごとに決めたキーで登録する", () => {
    const expected = [...EXISTING_KEYS, ...Object.keys(ADDED.ja)].sort();
    expect(Object.keys(gateBundle("ja")).sort()).toEqual(
      [...expected, ...Object.keys(updates)].sort(),
    );
    expect(Object.keys(gateBundle("en")).sort()).toEqual(expected);
  });

  it.each(Object.entries(updates))(
    "%s は表示言語によらず同じ固定文を返す",
    (key, text) => {
      expect(gateBundle("ja")[key]).toBe(text);
      expect(gateBundle("en")).not.toHaveProperty(key);
      expect(i18next.getFixedT("en")(`${GATE}.${key}`)).toBe(text);
    },
  );

  it.each(["ja", "en"] as const)(
    "%s：どの文も空でなく、補間の印（{{）や、loop が足す「Error:」の接頭辞を含まない",
    (language) => {
      for (const text of Object.values(gateBundle(language))) {
        expect(typeof text).toBe("string");
        expect((text as string).trim()).not.toBe("");
        expect(text as string).not.toMatch(/\{\{|^Error:/);
      }
    },
  );
});

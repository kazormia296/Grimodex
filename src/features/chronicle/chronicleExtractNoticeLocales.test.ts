import en from "@/locales/en.json";
import ja from "@/locales/ja.json";
import { describe, expect, it } from "vitest";

const jaExtract: Record<string, string> = ja.chronicle.extract;
const enExtract: Record<string, string> = en.chronicle.extract;

// 問442 で承認された三つの案内の文。ja と en の両方を固定する。
// 文言を変えるには、もう一度の確認が要る。
describe("年表の抽出画面の案内（問442）の文言", () => {
  it("keeps the approved ja wording exactly", () => {
    expect(jaExtract.noticePendingReview).toBe(
      "前の組に、取り込みや拒否がまだの提案が{{count}}件あります。前の組の提案は、この組とは別にそのまま保存されています。承認済みで秘密の印を外した提案は、取り込まなくても関連する過去シーンに使われることがあります。",
    );
    expect(jaExtract.bulkApprove).toBe("条件を満たす提案をまとめて承認");
    expect(jaExtract.bulkApproveDescription).toBe(
      "条件を満たす提案 {{count}} 件の秘密の印を外して承認します。承認した提案は、後の場面の関連する過去シーンに出ることがあります。出典の場面に Scope が設定されていれば、後の場面が Scope に合う時だけ出ます。関連する過去シーンには根拠の抜粋が出ます（本文は「根拠の本文を開く」から読めます）。年表だけに入れたい提案は、1 件ずつ承認してください。",
    );
  });

  it("has a one and an other form for each counted en notice, and English keeps the same meaning", () => {
    expect(new Intl.PluralRules("en").select(1)).toBe("one");
    expect(new Intl.PluralRules("en").select(2)).toBe("other");
    for (const key of ["noticePendingReview", "bulkApproveDescription"]) {
      expect(enExtract[`${key}_one`], `${key}_one`).toContain("{{count}}");
      expect(enExtract[`${key}_other`], `${key}_other`).toContain("{{count}}");
      expect(enExtract[`${key}_one`]).not.toBe(enExtract[`${key}_other`]);
    }
    expect(enExtract.noticePendingReview_other).toBe(
      "{{count}} proposals from the previous batch have not been imported or rejected yet. They are still saved as they are, separately from this batch. Approved proposals whose secret mark has been removed may be used for related past scenes even if you do not import them.",
    );
    expect(enExtract.noticePendingReview_one).toBe(
      "{{count}} proposal from the previous batch has not been imported or rejected yet. It is still saved as it is, separately from this batch. Approved proposals whose secret mark has been removed may be used for related past scenes even if you do not import them.",
    );
    expect(enExtract.bulkApprove).toBe(
      "Approve all proposals that meet the conditions",
    );
    expect(enExtract.bulkApproveDescription_one).toBe(
      'Removes the secret mark from {{count}} proposal that meets the conditions and approves it. An approved proposal may appear in the related past scenes of a later scene. If the source scene has a Scope set, it appears only in later scenes that match that Scope. Related past scenes show an excerpt of the evidence; the full text can be read from "Open supporting passage". If you only want a proposal in the timeline, approve it one at a time.',
    );
    expect(enExtract.bulkApproveDescription_other).toBe(
      'Removes the secret mark from {{count}} proposals that meet the conditions and approves them. An approved proposal may appear in the related past scenes of a later scene. If the source scene has a Scope set, it appears only in later scenes that match that Scope. Related past scenes show an excerpt of the evidence; the full text can be read from "Open supporting passage". If you only want a proposal in the timeline, approve it one at a time.',
    );
  });
});

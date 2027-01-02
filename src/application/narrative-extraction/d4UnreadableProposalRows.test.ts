import { describe, expect, it } from "vitest";
import jaLocale from "@/locales/ja.json";
import enLocale from "@/locales/en.json";
import { ensureLocale } from "@/lib/i18n";
import { buildUnreadableProposalRows } from "./d4UnreadableProposalRows";

describe("buildUnreadableProposalRows", () => {
  it("returns no rows for an empty input", () => {
    expect(buildUnreadableProposalRows([], "ja")).toEqual({
      count: 0,
      rows: [],
    });
  });

  it("maps each known code to its Japanese and English reason", async () => {
    await ensureLocale("en");
    const unreadable = [
      { proposalId: "payload", code: "NEX_D4_UNREADABLE_PAYLOAD" },
      { proposalId: "missing", code: "NEX_D4_UNREADABLE_ENVELOPE_MISSING" },
      { proposalId: "broken", code: "NEX_D4_UNREADABLE_ENVELOPE_BROKEN" },
      { proposalId: "revision", code: "NEX_D4_UNREADABLE_REVISION" },
    ];
    const ja = buildUnreadableProposalRows(unreadable, "ja");
    const en = buildUnreadableProposalRows(unreadable, "en");

    const expectedJaReasons = [
      "本文が読めないため、開けません。",
      "付帯情報が無いため、開けません。",
      "付帯情報が壊れているため、開けません。",
      "版が見つからないため、開けません。",
    ];
    const expectedEnReasons = [
      "Its content cannot be read, so it cannot be opened.",
      "Its metadata is missing, so it cannot be opened.",
      "Its metadata is damaged, so it cannot be opened.",
      "Its revision cannot be found, so it cannot be opened.",
    ];
    expect(jaLocale.narrativeMaintenance.unreadableProposal.reasons).toEqual({
      payload: expectedJaReasons[0],
      envelopeMissing: expectedJaReasons[1],
      envelopeBroken: expectedJaReasons[2],
      revision: expectedJaReasons[3],
      fallback: "理由を確かめられませんでした。",
    });
    expect(enLocale.narrativeMaintenance.unreadableProposal.reasons).toEqual({
      payload: expectedEnReasons[0],
      envelopeMissing: expectedEnReasons[1],
      envelopeBroken: expectedEnReasons[2],
      revision: expectedEnReasons[3],
      fallback: "The reason could not be confirmed.",
    });
    expect(ja.rows.map((row) => row.reason)).toEqual(expectedJaReasons);
    expect(en.rows.map((row) => row.reason)).toEqual(expectedEnReasons);
    expect(jaLocale.narrativeMaintenance.unreadableProposal.discardLabel).toBe(
      "この提案を破棄",
    );
    expect(
      jaLocale.narrativeMaintenance.unreadableProposal.discardConfirmation,
    ).toBe("この提案を破棄します。元に戻せません。");
    expect(enLocale.narrativeMaintenance.unreadableProposal.discardLabel).toBe(
      "Discard this proposal",
    );
    expect(
      enLocale.narrativeMaintenance.unreadableProposal.discardConfirmation,
    ).toBe("This proposal will be discarded. This cannot be undone.");
  });

  it("shows a fallback reason for an unknown code", () => {
    expect(
      buildUnreadableProposalRows(
        [{ proposalId: "unknown", code: "OTHER" }],
        "ja",
      ).rows[0]?.reason,
    ).toBe("理由を確かめられませんでした。");
    expect(
      buildUnreadableProposalRows(
        [{ proposalId: "unknown", code: "OTHER" }],
        "en",
      ).rows[0]?.reason,
    ).toBe("The reason could not be confirmed.");
  });

  it("preserves the number and order of input rows", () => {
    const unreadable = [
      { proposalId: "first", code: "NEX_D4_UNREADABLE_PAYLOAD" },
      { proposalId: "second", code: "NEX_D4_UNREADABLE_REVISION" },
      { proposalId: "third", code: "NEX_D4_UNREADABLE_ENVELOPE_BROKEN" },
    ];
    const result = buildUnreadableProposalRows(unreadable, "ja");

    expect(result.count).toBe(3);
    expect(result.rows.map((row) => row.proposalId)).toEqual([
      "first",
      "second",
      "third",
    ]);
    expect(result.rows).toHaveLength(unreadable.length);
  });

  it("adds discard text only to each row, not the count", () => {
    const result = buildUnreadableProposalRows(
      [{ proposalId: "one", code: "OTHER" }],
      "ja",
    );
    expect(result).toEqual({
      count: 1,
      rows: [
        {
          proposalId: "one",
          reason: "理由を確かめられませんでした。",
          discardLabel: "この提案を破棄",
          discardConfirmation: "この提案を破棄します。元に戻せません。",
        },
      ],
    });
    expect(
      buildUnreadableProposalRows([{ proposalId: "one", code: "OTHER" }], "en")
        .rows[0],
    ).toMatchObject({
      discardLabel: "Discard this proposal",
      discardConfirmation:
        "This proposal will be discarded. This cannot be undone.",
    });
  });
});

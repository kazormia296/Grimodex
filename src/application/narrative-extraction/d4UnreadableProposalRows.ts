type UnreadableProposal = { proposalId: string; code: string };
type Locale = "ja" | "en";

export type UnreadableProposalRow = {
  proposalId: string;
  reason: string;
  discardLabel: string;
  discardConfirmation: string;
};

const reasons: Record<string, Record<Locale, string>> = {
  NEX_D4_UNREADABLE_PAYLOAD: {
    ja: "本文が読めないため、開けません。",
    en: "Its content cannot be read, so it cannot be opened.",
  },
  NEX_D4_UNREADABLE_ENVELOPE_MISSING: {
    ja: "付帯情報が無いため、開けません。",
    en: "Its metadata is missing, so it cannot be opened.",
  },
  NEX_D4_UNREADABLE_ENVELOPE_BROKEN: {
    ja: "付帯情報が壊れているため、開けません。",
    en: "Its metadata is damaged, so it cannot be opened.",
  },
  NEX_D4_UNREADABLE_REVISION: {
    ja: "版が見つからないため、開けません。",
    en: "Its revision cannot be found, so it cannot be opened.",
  },
};

const fallbackReason: Record<Locale, string> = {
  ja: "理由を確かめられませんでした。",
  en: "The reason could not be confirmed.",
};

const discardText: Record<
  Locale,
  Pick<UnreadableProposalRow, "discardLabel" | "discardConfirmation">
> = {
  ja: {
    discardLabel: "この提案を破棄",
    discardConfirmation: "この提案を破棄します。元に戻せません。",
  },
  en: {
    discardLabel: "Discard this proposal",
    discardConfirmation:
      "This proposal will be discarded. This cannot be undone.",
  },
};

export function buildUnreadableProposalRows(
  unreadable: readonly UnreadableProposal[],
  locale: Locale,
): { count: number; rows: UnreadableProposalRow[] } {
  return {
    count: unreadable.length,
    rows: unreadable.map(({ proposalId, code }) => ({
      proposalId,
      reason: reasons[code]?.[locale] ?? fallbackReason[locale],
      ...discardText[locale],
    })),
  };
}

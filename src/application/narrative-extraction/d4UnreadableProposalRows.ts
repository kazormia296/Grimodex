import i18next from "@/lib/i18n";

type UnreadableProposal = { proposalId: string; code: string };
type Locale = "ja" | "en";

export type UnreadableProposalRow = {
  proposalId: string;
  reason: string;
  discardLabel: string;
  discardConfirmation: string;
};

const reasonKeys: Record<string, string> = {
  NEX_D4_UNREADABLE_PAYLOAD: "payload",
  NEX_D4_UNREADABLE_ENVELOPE_MISSING: "envelopeMissing",
  NEX_D4_UNREADABLE_ENVELOPE_BROKEN: "envelopeBroken",
  NEX_D4_UNREADABLE_REVISION: "revision",
};

export function buildUnreadableProposalRows(
  unreadable: readonly UnreadableProposal[],
  locale: Locale,
): { count: number; rows: UnreadableProposalRow[] } {
  return {
    count: unreadable.length,
    rows: unreadable.map(({ proposalId, code }) => ({
      proposalId,
      reason: i18next.t(
        `narrativeMaintenance.unreadableProposal.reasons.${reasonKeys[code] ?? "fallback"}`,
        { lng: locale },
      ),
      discardLabel: i18next.t(
        "narrativeMaintenance.unreadableProposal.discardLabel",
        { lng: locale },
      ),
      discardConfirmation: i18next.t(
        "narrativeMaintenance.unreadableProposal.discardConfirmation",
        { lng: locale },
      ),
    })),
  };
}

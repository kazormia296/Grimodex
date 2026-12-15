/**
 * 抽出の画面の候補の行（U5b）が、カードを置く親の幅で横にはみ出さないことを、
 * 実 Chromium で見る。親の幅は、一覧の列の最小（180px）と 320px。
 * 候補の題は長く、区切りの無い英数字を含む。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import i18next from "i18next";
import {
  ChronicleProposalCard,
  type ChronicleCandidateRow,
} from "./ChronicleProposalCard";
import { ensureChronicleActionResultTranslations } from "./chronicleActionResultText";
import {
  buildProposalSafetyFlags,
  type ChronicleReviewProposal,
} from "./chronicleExtractionStore";

const LONG_TITLE =
  "教会への砲撃が起きた翌朝の撤退命令の確認と、その後の長い議論の記録 " +
  "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopqrstuvwxyz".repeat(2);

const rows: readonly ChronicleCandidateRow[] = [
  {
    eventId: "event-10",
    title: LONG_TITLE,
    reasons: ["same-title", "previously-different"],
  },
  { eventId: "event-11", title: "短い題", reasons: ["same-quote"] },
];

function proposal(): ChronicleReviewProposal {
  const match = { status: "none" } as const;
  return {
    proposalId: "proposal-1",
    revisionId: "rev-1",
    proposalKey: "key-1",
    status: "unreviewed",
    applicability: "applicable",
    displayTitle: "教会への砲撃",
    payload: null,
    plannedTitle: "教会への砲撃",
    plannedMatch: match,
    match,
    evidence: [],
    safety: buildProposalSafetyFlags({
      match,
      actuality: "actual",
      evidenceMethods: ["exact"],
    }),
    probableDuplicateChoice: null,
    application: null,
    redecide: null,
    existingEvents: [
      { eventId: "event-10", reasons: ["same-title"] },
      { eventId: "event-11", reasons: ["same-quote"] },
    ],
  };
}

beforeAll(async () => {
  ensureChronicleActionResultTranslations();
  await i18next.changeLanguage("ja");
});

afterEach(() => {
  cleanup();
});

describe("candidate rows inside a proposal card", () => {
  it.each([180, 320])(
    "does not overflow the card in a %ipx column",
    (width) => {
      render(
        <div data-testid="column" style={{ width: `${width}px` }}>
          <ChronicleProposalCard
            proposal={proposal()}
            candidates={rows}
            onDuplicateChoice={vi.fn()}
          />
        </div>,
      );
      const column = document.querySelector<HTMLElement>(
        '[data-testid="column"]',
      );
      const card = document.querySelector<HTMLElement>(
        '[data-testid="chronicle-proposal-card-proposal-1"]',
      );
      const list = document.querySelector<HTMLElement>(
        '[data-testid="chronicle-candidate-rows-proposal-1"]',
      );
      expect(column).not.toBeNull();
      expect(card).not.toBeNull();
      expect(list).not.toBeNull();
      expect(card!.scrollWidth).toBeLessThanOrEqual(card!.clientWidth);
      expect(list!.scrollWidth).toBeLessThanOrEqual(list!.clientWidth);
      const cardRight = card!.getBoundingClientRect().right;
      expect(column!.getBoundingClientRect().right).toBeGreaterThanOrEqual(
        cardRight - 0.5,
      );
      for (const title of list!.querySelectorAll<HTMLElement>("li > span")) {
        expect(title.getBoundingClientRect().right).toBeLessThanOrEqual(
          cardRight + 0.5,
        );
      }
    },
  );
});

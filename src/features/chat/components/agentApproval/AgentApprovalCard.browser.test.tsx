/**
 * 実 Chromium で、幅の狭いチャット欄でも承認カードの中身とボタンが
 * 横にはみ出さないことを確かめる（happy-dom は実寸を計算しない）。
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { AgentApprovalCard as Card } from "@/../electron/shared/agentApprovalWire";
import { changeUiLanguage } from "@/lib/i18n";
import AgentApprovalCard from "./AgentApprovalCard";
import type { AgentApprovalCardApi } from "./useAgentApprovalCard";

vi.mock("@/features/chronicle/api", () => ({
  getProjectCalendar: vi.fn(),
  calendarFromRow: vi.fn(),
}));

/** 折り返せる所の無い長い語。 */
const LONG = "a".repeat(160);
const ref = (id: string) => ({ id, label: LONG });

const CARDS: readonly [string, Card][] = [
  [
    "fields",
    {
      layout: "fields",
      toolName: "update_codex_entry",
      target: ref("c1"),
      fields: [
        {
          field: "summary",
          before: { kind: "text", text: LONG },
          after: { kind: "text", text: `${LONG}\n${LONG}` },
        },
      ],
    },
  ],
  [
    "tree",
    {
      layout: "tree",
      toolName: "apply_ai_tree_plan",
      changes: [
        {
          op: "move",
          node: ref("s1"),
          fromParent: ref("f1"),
          toParent: ref("f2"),
          position: { kind: "after", sibling: ref("s2") },
        },
        {
          op: "rename",
          node: ref("s3"),
          titleBefore: LONG,
          titleAfter: LONG,
        },
      ],
    },
  ],
];

function api(card: Card): AgentApprovalCardApi {
  return {
    get: async () => ({
      kind: "awaiting",
      interactionId: "i1",
      executionId: "x1",
      chatMessageId: "m1",
      toolCallId: "t1",
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      card,
    }),
    answer: async () => "accepted",
    onChanged: () => () => {},
  };
}

describe("AgentApprovalCard layout", () => {
  it.each([
    ["ja", "承認して実行"],
    ["en", "Approve and apply"],
  ])("resolves its strings in %s", async (language, approve) => {
    await changeUiLanguage(language);
    try {
      render(
        <AgentApprovalCard
          projectId="p1"
          interactionId="i1"
          api={api(CARDS[1][1])}
        />,
      );
      await screen.findByRole("button", { name: approve });
      expect(screen.getByTestId("agent-approval-card").textContent).not.toMatch(
        /chat\.agentApproval|common\.|\{\{/,
      );
    } finally {
      await changeUiLanguage("ja");
    }
  });

  it("places each update below its owner heading in a narrow column", async () => {
    const card: Card = {
      layout: "fields",
      toolName: "update_event",
      target: ref("e1"),
      fields: [
        { field: "note", owner: "ai", before: null, after: null },
        { field: "title", owner: "protected", before: null, after: null },
      ],
    };
    render(
      <div style={{ width: 280 }}>
        <AgentApprovalCard projectId="p1" interactionId="i1" api={api(card)} />
      </div>,
    );
    const protectedHeading = await screen.findByRole("heading", {
      name: "保護された項目",
    });
    const aiHeading = screen.getByRole("heading", { name: "AI の項目" });
    const title = screen
      .getByTestId("approval-after-title")
      .getBoundingClientRect();
    const note = screen
      .getByTestId("approval-after-note")
      .getBoundingClientRect();
    expect(protectedHeading.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      title.top,
    );
    expect(title.bottom).toBeLessThanOrEqual(
      aiHeading.getBoundingClientRect().top,
    );
    expect(aiHeading.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      note.top,
    );
  });

  it.each(CARDS)(
    "keeps the %s card inside a narrow column",
    async (_name, card) => {
      render(
        <div style={{ width: 280 }}>
          <AgentApprovalCard
            projectId="p1"
            interactionId="i1"
            api={api(card)}
          />
        </div>,
      );
      const buttons = await screen.findAllByRole("button");
      expect(buttons).toHaveLength(2);
      const section = screen.getByTestId("agent-approval-card");
      expect(section.getBoundingClientRect().width).toBeLessThanOrEqual(280);
      // 中にスクロールする枠があるので、外枠の幅や矩形だけでは分からない。
      // どの要素も横にはみ出していないことを見る。
      const overflowing = [section, ...section.querySelectorAll("*")].filter(
        (element) =>
          element.clientWidth > 0 &&
          element.scrollWidth > element.clientWidth + 1,
      );
      expect(
        overflowing.map((element) => element.outerHTML.slice(0, 80)),
      ).toEqual([]);
    },
  );
});

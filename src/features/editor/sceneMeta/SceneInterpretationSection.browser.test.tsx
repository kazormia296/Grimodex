/**
 * 節「この場面の解釈」が、狭いサイドペインの幅で横にはみ出さないことを実 Chromium で測る。
 *
 * サイドペインの既定幅（エディタの 20%）は、既定の配置で計算上 82〜130px と見込まれる
 * （SRA/1 設計 §3）。happy-dom は flex／折り返しの実寸を計算しないので、カードの本文・
 * 状態の印・ボタンが幅の中に収まることは、ここでだけ確かめられる。
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  SceneProposalItem,
  SceneProposalPage,
} from "@/application/narrative-extraction/nativeApi";
import { SceneInterpretationSection } from "./SceneInterpretationSection";

const list = vi.fn();

vi.mock(
  "@/application/narrative-extraction/nativeApi",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/application/narrative-extraction/nativeApi")
    >()),
    narrativeExtractionListSceneProposals: (...args: unknown[]) =>
      list(...args),
  }),
);

const LONG_WORD = "Supercalifragilisticexpialidocious".repeat(2);

function longItem(proposalId: string): SceneProposalItem {
  return {
    proposalId,
    revisionId: `${proposalId}-r`,
    title: `${LONG_WORD} 転校生が来て、教室の空気が一変する場面の長い題`,
    evidence: [
      {
        sceneId: "s1",
        quote: `${LONG_WORD} 新しい生徒が教室に入ってきて、全員が一斉に振り向いた`,
      },
    ],
    evidenceTruncated: true,
    otherSceneIds: ["s2", "s3"],
    reviewState: "unreviewed",
    sourceState: "stale",
    chronicleState: "not-applied",
    probableDuplicate: "probable",
    relatedUse: {
      likely: false,
      reasons: ["scope-unresolved", "scope-unsupported", "source-stale"],
    },
    rejectedBy: "event-removed",
    removedVia: "screen-delete",
    rejectedAt: "2026-12-06T10:00:00Z",
    reapproval: { available: true, reason: null },
  } as unknown as SceneProposalItem;
}

const PAGE: SceneProposalPage = {
  items: [longItem("p1"), longItem("p2")],
  nextCursor: "more",
  limit: 20,
};

const sceneTitleOf = (id: string) =>
  id === "s1" ? "朝の教室" : `${LONG_WORD}-${id}`;

it("keeps focus on the expanded heading when opened with Enter", async () => {
  list.mockResolvedValue(PAGE);
  const user = userEvent.setup();
  render(
    <SceneInterpretationSection
      projectId="proj"
      sceneId="s1"
      sceneTitleOf={sceneTitleOf}
    />,
  );
  const toggle = screen.getByRole("button", { name: /この場面の解釈/ });
  toggle.focus();
  expect(document.activeElement).toBe(toggle);
  await user.keyboard("{Enter}");

  await screen.findAllByTestId("scene-interpretation-card");
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: /この場面の解釈/, expanded: true }),
  );
});

describe("SceneInterpretationSection — 狭い幅での収まり (幾何 invariant)", () => {
  it.each([82, 130, 200, 320])(
    "幅 %ipx で、カード・印・ボタンが幅の外へはみ出さない",
    async (width) => {
      list.mockResolvedValue(PAGE);
      render(
        <div data-testid="box" style={{ width, overflow: "visible" }}>
          <SceneInterpretationSection
            projectId="proj"
            sceneId="s1"
            sceneTitleOf={sceneTitleOf}
          />
        </div>,
      );
      fireEvent.click(screen.getByRole("button", { name: /この場面の解釈/ }));
      await screen.findAllByTestId("scene-interpretation-card");
      await screen.findByTestId("scene-interpretation-reapprove");
      const box = screen.getByTestId("box");
      // 開く動き（高さと不透明度）が終わってから測る。
      await waitFor(() => {
        const cards = screen.getAllByTestId("scene-interpretation-card");
        expect(cards[0].getBoundingClientRect().height).toBeGreaterThan(0);
        expect(
          getComputedStyle(screen.getByTestId("scene-interpretation-section"))
            .opacity,
        ).toBe("1");
      });
      await new Promise((resolve) => setTimeout(resolve, 400));

      const bound = box.getBoundingClientRect();
      expect(bound.width).toBeGreaterThan(0);
      const overflowing: string[] = [];
      for (const element of box.querySelectorAll<HTMLElement>("*")) {
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        if (rect.right > bound.right + 1 || rect.left < bound.left - 1) {
          overflowing.push(
            `${element.tagName.toLowerCase()} "${(element.textContent ?? "").slice(0, 24)}" ${Math.round(rect.left - bound.left)}..${Math.round(rect.right - bound.left)} / ${Math.round(bound.width)}`,
          );
        }
      }
      expect(overflowing, overflowing.join("\n")).toEqual([]);
      expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth + 1);
    },
  );
});

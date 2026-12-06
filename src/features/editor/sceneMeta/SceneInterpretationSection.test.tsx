// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import i18next from "i18next";
import type {
  SceneProposalItem,
  SceneProposalPage,
} from "@/application/narrative-extraction/nativeApi";
import { SceneInterpretationSection } from "./SceneInterpretationSection";

const list = vi.fn();
const reapprove = vi.fn();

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
vi.mock("@/features/chronicle/chronicleReapproveAll", () => ({
  reapproveInChunks: (...args: unknown[]) => reapprove(...args),
}));

const SCENES: Readonly<Record<string, string>> = {
  s1: "朝の教室",
  s2: "放課後の屋上",
};
const sceneTitleOf = (id: string) => SCENES[id] ?? null;

// Built with a cast so the fixture does not depend on which fields of the
// page item a neighbouring change adds (the reader's identifiers).
const BASE = {
  proposalId: "p1",
  revisionId: "r1",
  title: "転校生が来る",
  evidence: [{ sceneId: "s1", quote: "新しい生徒が教室に入ってきた" }],
  evidenceTruncated: false,
  otherSceneIds: [],
  reviewState: "unreviewed",
  sourceState: "fresh",
  chronicleState: "not-applied",
  probableDuplicate: "none",
  relatedUse: { likely: true, reasons: [] },
  rejectedBy: null,
  removedVia: null,
  rejectedAt: null,
  reapproval: { available: false, reason: null },
};

function item(over: Record<string, unknown> = {}): SceneProposalItem {
  return { ...BASE, ...over } as unknown as SceneProposalItem;
}

function page(
  items: readonly SceneProposalItem[],
  nextCursor: string | null = null,
): SceneProposalPage {
  return { items, nextCursor, limit: 20 };
}

function renderSection(
  over: { sceneId?: string | null; refreshKey?: unknown } = {},
) {
  const props = {
    projectId: "proj",
    sceneId: "s1" as string | null,
    sceneTitleOf,
    ...over,
  };
  return render(<SceneInterpretationSection {...props} />);
}

async function openSection() {
  fireEvent.click(screen.getByRole("button", { name: /この場面の解釈/ }));
  await waitFor(() => expect(list).toHaveBeenCalled());
}

beforeEach(() => {
  list.mockReset();
  reapprove.mockReset();
});

afterEach(async () => {
  cleanup();
  await i18next.changeLanguage("ja");
});

describe("SceneInterpretationSection", () => {
  it("is closed by default and reads nothing until it is opened (S1)", async () => {
    list.mockResolvedValue(page([item()]));
    renderSection();
    const section = screen.getByTestId("scene-interpretation-section");
    const toggle = screen.getByRole("button", { name: /この場面の解釈/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(list).not.toHaveBeenCalled();
    expect(screen.queryByTestId("scene-interpretation-card")).toBeNull();

    toggle.focus();
    fireEvent.click(toggle);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: /この場面の解釈/, expanded: true }),
    );
    expect(screen.getByLabelText("読み込み中…")).toBeTruthy();
    expect(screen.getByTestId("scene-interpretation-section")).toBe(section);
    expect(list).not.toHaveBeenCalled();

    expect(await screen.findByTestId("scene-interpretation-card")).toBeTruthy();
    expect(screen.getByTestId("scene-interpretation-section")).toBe(section);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: /この場面の解釈/, expanded: true }),
    );
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0][0]).toMatchObject({
      projectId: "proj",
      sceneId: "s1",
    });
  });

  it("keeps focus on the expanded heading when opened with focus", async () => {
    list.mockResolvedValue(page([item()]));
    renderSection();
    const toggle = screen.getByRole("button", { name: /この場面の解釈/ });
    toggle.focus();
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle);

    await screen.findByTestId("scene-interpretation-card");
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: /この場面の解釈/, expanded: true }),
    );
  });

  it("does not take focus when opened without focus", async () => {
    list.mockResolvedValue(page([item()]));
    renderSection();
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(screen.getByRole("button", { name: /この場面の解釈/ }));

    await screen.findByTestId("scene-interpretation-card");
    expect(document.activeElement).toBe(document.body);
  });

  it("reuses the loaded proposals when reopened and stays open when the scene changes", async () => {
    list
      .mockResolvedValueOnce(page([item()]))
      .mockResolvedValueOnce(page([item({ title: "屋上で会う" })]));
    const view = renderSection();
    await openSection();
    await screen.findByTestId("scene-interpretation-card");

    const toggle = screen.getByRole("button", { name: /この場面の解釈/ });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("転校生が来る")).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(1);

    view.rerender(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s2"
        sceneTitleOf={sceneTitleOf}
      />,
    );
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("屋上で会う")).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith({ projectId: "proj", sceneId: "s2" });
  });

  it("renders nothing without a project or a scene", () => {
    const { container } = renderSection({ sceneId: null });
    expect(container.textContent).toBe("");
    expect(list).not.toHaveBeenCalled();
  });

  it("shows the title, the quote with its scene name and three separate worded states (S3)", async () => {
    list.mockResolvedValue(
      page([
        item({
          reviewState: "approved",
          sourceState: "stale",
          chronicleState: "applied",
          evidence: [
            { sceneId: "s1", quote: "新しい生徒が教室に入ってきた" },
            { sceneId: "s1", quote: "先生が名前を黒板に書いた" },
            { sceneId: "s1", quote: "三つ目の引用" },
          ],
          otherSceneIds: ["s2", "unknown-scene"],
        }),
      ]),
    );
    renderSection();
    await openSection();
    const card = await screen.findByTestId("scene-interpretation-card");
    expect(card.textContent).toContain("転校生が来る");
    expect(card.textContent).toContain("新しい生徒が教室に入ってきた");
    expect(card.textContent).toContain("朝の教室");
    // Two quotes are shown; the rest is said, not dropped silently.
    expect(card.textContent).not.toContain("三つ目の引用");
    expect(card.textContent).toContain("ほかにも引用があります");
    expect(card.textContent).toContain("放課後の屋上");
    expect(card.textContent).toContain("（名前のない場面）");
    // The category is part of each state's text.
    expect(card.textContent).toContain("確認承認済み");
    expect(card.textContent).toContain("参照元場面が変わりました");
    expect(card.textContent).toContain("年表取り込み済み");
  });

  it("says when Native keeps a proposal out of Related Scenes, and stays quiet for 'not approved yet' (S4)", async () => {
    list.mockResolvedValue(
      page([
        item({
          proposalId: "p1",
          relatedUse: { likely: false, reasons: ["not-approved"] },
        }),
        item({
          proposalId: "p2",
          relatedUse: {
            likely: false,
            reasons: ["not-approved", "scope-unresolved"],
          },
        }),
        item({
          proposalId: "p3",
          relatedUse: { likely: false, reasons: ["scope-unsupported"] },
        }),
      ]),
    );
    renderSection();
    await openSection();
    const cards = await screen.findAllByTestId("scene-interpretation-card");
    expect(cards[0].textContent).not.toContain(
      "関連する過去シーンには使われません",
    );
    expect(cards[1].textContent).toContain(
      "関連する過去シーンには使われません",
    );
    expect(cards[1].textContent).toContain("範囲（Scope）が設定されていません");
    expect(cards[1].textContent).not.toContain("まだ承認されていません");
    expect(cards[2].textContent).toContain("複数の場面にまたがる");
  });

  it("flags a suspected duplicate and a removal, in words", async () => {
    list.mockResolvedValue(
      page([
        item({ proposalId: "p1", probableDuplicate: "probable" }),
        item({
          proposalId: "p2",
          reviewState: "rejected",
          rejectedBy: "event-removed",
          removedVia: "screen-delete",
          rejectedAt: null,
          reapproval: { available: false, reason: "event-missing" },
        }),
      ]),
    );
    renderSection();
    await openSection();
    const cards = await screen.findAllByTestId("scene-interpretation-card");
    expect(cards[0].textContent).toContain(
      "同じ出来事が年表にあるかもしれません",
    );
    expect(cards[1].textContent).toContain("年表での削除で外れました");
    expect(cards[1].textContent).toContain(
      "取り込んだ出来事が年表にありません",
    );
  });

  it("shows the count only after the section has read, with 以上 when more pages exist", async () => {
    list.mockResolvedValue(page([item(), item({ proposalId: "p2" })], "c1"));
    renderSection();
    expect(screen.queryByTestId("scene-interpretation-count")).toBeNull();
    await openSection();
    expect(
      await screen.findByTestId("scene-interpretation-count"),
    ).toHaveTextContent("2 件以上");
    list.mockResolvedValue(page([item({ proposalId: "p3" })], null));
    fireEvent.click(screen.getByRole("button", { name: "続きを読み込む" }));
    await waitFor(() =>
      expect(
        screen.getByTestId("scene-interpretation-count"),
      ).toHaveTextContent("3 件"),
    );
    expect(
      screen.getByTestId("scene-interpretation-count"),
    ).not.toHaveTextContent("以上");
  });

  it("says so when there is nothing, and offers a retry when the read fails", async () => {
    list.mockResolvedValueOnce(page([]));
    renderSection();
    await openSection();
    expect(
      await screen.findByText("この場面を根拠にする提案はありません"),
    ).toBeTruthy();
    cleanup();

    list.mockReset();
    list.mockRejectedValueOnce(new Error("boom"));
    renderSection();
    await openSection();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "提案を読み込めませんでした",
    );
    list.mockResolvedValueOnce(page([item()]));
    fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
    expect(await screen.findByTestId("scene-interpretation-card")).toBeTruthy();
  });

  it("does not open, notify or move the focus when a signal arrives; only the count changes (S5)", async () => {
    list.mockResolvedValue(page([item()]));
    const view = renderSection({ refreshKey: 1 });
    // Closed and never opened: a signal reads nothing.
    view.rerender(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s1"
        sceneTitleOf={sceneTitleOf}
        refreshKey={2}
      />,
    );
    expect(list).not.toHaveBeenCalled();

    await openSection();
    await screen.findByTestId("scene-interpretation-card");
    const toggle = screen.getByRole("button", { name: /この場面の解釈/ });
    toggle.focus();
    list.mockResolvedValue(page([item(), item({ proposalId: "p2" })]));
    view.rerender(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s1"
        sceneTitleOf={sceneTitleOf}
        refreshKey={3}
      />,
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("scene-interpretation-count"),
      ).toHaveTextContent("2 件"),
    );
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(document.activeElement).toBe(toggle);
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(toggle);
    list.mockResolvedValue(page([item()]));
    view.rerender(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s1"
        sceneTitleOf={sceneTitleOf}
        refreshKey={4}
      />,
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("scene-interpretation-count"),
      ).toHaveTextContent("1 件"),
    );
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(toggle);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the number to approve again before pressing, then approves exactly those (RA7)", async () => {
    list.mockResolvedValue(
      page([
        item({
          proposalId: "p1",
          revisionId: "r1",
          reapproval: { available: true, reason: null },
        }),
        item({
          proposalId: "p2",
          revisionId: "r2",
          reapproval: { available: true, reason: null },
        }),
        item({
          proposalId: "p3",
          revisionId: "r3",
          reapproval: { available: false, reason: "already-approved" },
        }),
      ]),
    );
    reapprove.mockResolvedValue({
      approved: 2,
      skipped: [],
      failed: [],
      stopped: false,
      unprocessed: 0,
    });
    renderSection();
    await openSection();
    const button = await screen.findByTestId("scene-interpretation-reapprove");
    expect(button).toHaveTextContent("この場面の分を承認し直す（対象 2 件）");
    expect(reapprove).not.toHaveBeenCalled();

    fireEvent.click(button);
    await waitFor(() => expect(reapprove).toHaveBeenCalledTimes(1));
    expect(reapprove.mock.calls[0][0]).toBe("proj");
    expect(reapprove.mock.calls[0][1]).toEqual([
      { proposalId: "p1", revisionId: "r1" },
      { proposalId: "p2", revisionId: "r2" },
    ]);
    expect(
      await screen.findByTestId("scene-interpretation-reapprove-note"),
    ).toHaveTextContent("2 件を承認し直しました");
    // The list is read again after the press.
    await waitFor(() =>
      expect(list.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
  });

  it("says that only the loaded part counts while more pages exist", async () => {
    list.mockResolvedValue(
      page([item({ reapproval: { available: true, reason: null } })], "next"),
    );
    renderSection();
    await openSection();
    expect(await screen.findByText(/読み込んだ分だけが対象です/)).toBeTruthy();
  });

  it("reports a failed press without claiming success", async () => {
    list.mockResolvedValue(
      page([item({ reapproval: { available: true, reason: null } })]),
    );
    reapprove.mockResolvedValue({
      approved: 0,
      skipped: [],
      failed: [],
      stopped: true,
      unprocessed: 1,
      error: new Error("ipc"),
    });
    renderSection();
    await openSection();
    fireEvent.click(
      await screen.findByTestId("scene-interpretation-reapprove"),
    );
    expect(
      await screen.findByTestId("scene-interpretation-reapprove-note"),
    ).toHaveTextContent("承認し直せませんでした");
  });

  it("never shows the internal words (S6), in either language", async () => {
    const full = item({
      reviewState: "other",
      sourceState: "unknown",
      probableDuplicate: "probable",
      relatedUse: {
        likely: false,
        reasons: [
          "not-approved",
          "material-unavailable",
          "binding-invalid",
          "secret",
          "contract-unclassified",
          "scope-control-unclassified",
          "material-authority-unavailable",
          "scope-unresolved",
          "scope-unsupported",
          "evidence-mismatch",
          "source-stale",
          "source-unverified",
          "scene-dependent",
        ],
      },
      reapproval: { available: true, reason: null },
    });
    for (const language of ["ja", "en"] as const) {
      await i18next.changeLanguage(language);
      list.mockReset();
      list.mockResolvedValue(page([full], "more"));
      const view = renderSection();
      fireEvent.click(
        screen.getByRole("button", {
          name:
            language === "ja"
              ? "この場面の解釈"
              : "Interpretations of this scene",
        }),
      );
      await screen.findByTestId("scene-interpretation-card");
      const shown = view.container.textContent ?? "";
      expect(shown).not.toMatch(/\bNIR\b|\bIR\b|Revision/i);
      // No raw key or code reaches the screen.
      expect(shown).not.toMatch(
        /editor\.sceneDetail|scope-unresolved|not-approved/,
      );
      view.unmount();
    }
  });
});

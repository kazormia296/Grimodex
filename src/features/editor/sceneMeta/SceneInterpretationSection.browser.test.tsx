/**
 * 節「この場面の解釈」が、狭いサイドペインの幅で横にはみ出さないことを実 Chromium で測る。
 *
 * サイドペインの既定幅（エディタの 20%）は、既定の配置で計算上 82〜130px と見込まれる
 * （SRA/1 設計 §3）。happy-dom は flex／折り返しの実寸を計算しないので、カードの本文・
 * 状態の印・ボタンが幅の中に収まることは、ここでだけ確かめられる。
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18next from "i18next";
import type {
  SceneProposalItem,
  SceneProposalPage,
} from "@/application/narrative-extraction/nativeApi";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { SAME_BATCH_TEXT } from "@/features/chronicle/chronicleSameBatch";
import type {
  ChronicleProposalActionRef,
  ChronicleProposalActionResult,
} from "@/features/chronicle/extraction/chronicleProposalActions";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { SceneInterpretationSection } from "./SceneInterpretationSection";
// The panel is a lazy chunk. Loading it before the tests keeps the first cold
// import out of the first findBy's wait (1 s by default). A guard, not a confirmed cause.
beforeAll(async () => {
  await import("./SceneInterpretationPanel");
}, 30_000);

const list = vi.fn();
const listEvents = vi.fn();
const approve = vi.fn();
const apply = vi.fn();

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
// 年表の一括は開始時に旗を一度読む。ブラウザーの試験には Native が無いため、旗の読みを固定の値で返し、返らない読みで一括が止まらないようにする。
vi.mock(
  "@/features/narrative-extraction/runtime/narrativeRuntimePolicyApi",
  () => ({
    getNarrativeRuntimePolicy: async () => ({
      effectiveMode: "manual-apply",
      version: 1,
    }),
  }),
);
// The target read of the "same as before" count. Its default has no candidate; a test may replace it.
const defaultTargetRead = async () => ({
  kind: "target",
  target: { proposal: { existingEvents: [] } },
});
let targetRead: (...args: unknown[]) => Promise<unknown> = defaultTargetRead;
vi.mock("@/features/chronicle/extraction/chronicleProposalActions", () => ({
  approveAndApplyChronicleProposal: (ref: ChronicleProposalActionRef) =>
    approve(ref),
  recordChronicleProposalRejectionOrHold: vi.fn(),
  getChronicleProposalActionTarget: (...args: unknown[]) => targetRead(...args),
  retryChronicleProposalApply: (ref: ChronicleProposalActionRef) => apply(ref),
  getChronicleProposalApplyOrder: vi.fn(async () => ({
    createdAt: "2026-12-06",
    proposalSetId: "set1",
    indexByProposalId: new Map([["p3", 0]]),
  })),
  resolveChronicleProposalDuplicate: vi.fn(),
  resolveChronicleProposalCandidates: vi.fn(),
}));
// Only what the panel calls: the real module would pull the db client into the
// first load of the lazy panel.
vi.mock("@/features/chronicle/api", () => ({
  listEvents: (...args: unknown[]) => listEvents(...args),
}));

// The "same as before" count reads the list too. The focus test counts the list's own reads, so
// it switches the count off (the count then reads nothing) and the two cannot race.
let countReadsOn = true;
vi.mock("./sceneSameBatch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sceneSameBatch")>();
  return {
    ...actual,
    readSceneSameTargets: (
      ...args: Parameters<typeof actual.readSceneSameTargets>
    ) =>
      countReadsOn
        ? actual.readSceneSameTargets(...args)
        : Promise.resolve({ kind: "unavailable" as const }),
  };
});

beforeEach(() => {
  countReadsOn = true;
  list.mockReset();
  listEvents.mockReset();
  approve.mockReset();
  apply.mockReset();
  targetRead = defaultTargetRead;
  publishCurrentProjectId("proj");
  setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
});
afterEach(async () => {
  cleanup();
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  await i18next.changeLanguage("ja");
});

const LONG_WORD = "Supercalifragilisticexpialidocious".repeat(2);

function longItem(proposalId: string): SceneProposalItem {
  return {
    proposalId,
    runId: "run1",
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
    existingEvents: [],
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
  items: [
    longItem("p1"),
    {
      ...longItem("p2"),
      rejectedBy: null,
      removedVia: null,
      rejectedAt: null,
      reapproval: { available: false, reason: null },
    },
  ],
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

it("keeps the same card focused after a keyboard action removes its button", async () => {
  countReadsOn = false;
  const user = userEvent.setup();
  list.mockResolvedValueOnce(PAGE).mockResolvedValue({
    ...PAGE,
    items: PAGE.items.map((item) =>
      item.proposalId === "p2"
        ? { ...item, reviewState: "approved", chronicleState: "applied" }
        : item,
    ),
  });
  approve.mockImplementation((ref: ChronicleProposalActionRef) => ({
    kind: "applied",
    ref: { ...ref, proposalSetId: "set1" },
    commitId: "commit1",
    applied: true,
  }));
  const props = { projectId: "proj", sceneId: "s1", sceneTitleOf };
  const view = render(<SceneInterpretationSection {...props} />);
  const toggle = screen.getByRole("button", { name: /この場面の解釈/ });
  toggle.focus();
  await user.keyboard("{Enter}");
  const button = await screen.findByRole("button", {
    name: "承認して年表に入れる",
  });
  const card = button.closest("li")!;
  await user.tab();
  expect(button).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(await within(card).findByText("年表に取り込みました")).toBeVisible();
  expect(button).not.toBeInTheDocument();
  expect(card).toHaveFocus();
  view.rerender(<SceneInterpretationSection {...props} refreshKey={1} />);
  await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
  expect(card).toHaveFocus();
});

describe("SceneInterpretationSection — 狭い幅での収まり (幾何 invariant)", () => {
  it.each(
    [82, 130, 200, 320].flatMap((width) =>
      (["ja", "en"] as const).map((language) => [width, language] as const),
    ),
  )(
    "幅 %ipx (%s) で、カード・印・操作ボタン・結果が幅の外へはみ出さない",
    async (width, language) => {
      await act(async () => {
        await i18next.changeLanguage(language);
      });
      list.mockResolvedValue(PAGE);
      approve.mockImplementation((ref: ChronicleProposalActionRef) => ({
        kind: "failed",
        ref,
        stage: "apply",
        code: "RAW_ERROR",
        applied: false,
        approvalRecorded: false,
        retry: "reextract-or-reject",
        evidenceChanged: true,
        changedSceneIds: ["s2"],
      }));
      render(
        <div data-testid="box" style={{ width, overflow: "visible" }}>
          <SceneInterpretationSection
            projectId="proj"
            sceneId="s1"
            sceneTitleOf={sceneTitleOf}
          />
        </div>,
      );
      fireEvent.click(
        screen.getByRole("button", {
          name:
            language === "ja"
              ? /この場面の解釈/
              : /Interpretations of this scene/i,
        }),
      );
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

      const expectFits = () => {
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
      };
      expectFits();
      fireEvent.click(
        screen.getByRole("button", {
          name:
            language === "ja"
              ? "承認して年表に入れる"
              : "Approve and add to timeline",
        }),
      );
      const cardStatus = await within(
        screen.getAllByTestId("scene-interpretation-card")[1],
      ).findByRole("status");
      expect(cardStatus).toHaveTextContent(LONG_WORD);
      expectFits();

      list.mockImplementation(async ({ cursor }) =>
        cursor === "more"
          ? {
              ...PAGE,
              items: [{ ...longItem("p3"), reviewState: "approved" }],
              nextCursor: null,
            }
          : PAGE,
      );
      let completeApply!: (result: ChronicleProposalActionResult) => void;
      apply.mockReturnValue(
        new Promise((resolve) => {
          completeApply = resolve;
        }),
      );
      const batch = screen.getByRole("button", {
        name:
          language === "ja"
            ? "承認済みをまとめて年表に入れる"
            : "Add approved proposals to the timeline",
      });
      expect(batch).toBeVisible();
      const focused = screen.getByRole("button", { expanded: true });
      focused.focus();
      fireEvent.click(batch);
      await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
      const status = screen.getByTestId("chronicle-batch-status");
      expect(status).toHaveTextContent(
        language === "ja" ? "1/1 件目" : "Adding 1 of 1",
      );
      expect(focused).toHaveFocus();
      expectFits();
      await act(async () =>
        completeApply({
          kind: "failed",
          ref: apply.mock.calls[0][0],
          stage: "apply",
          code: "RAW_ERROR",
          applied: false,
          approvalRecorded: true,
          retry: "reextract-or-reject",
          evidenceChanged: true,
          changedSceneIds: ["s2"],
        }),
      );
      expect(status).toHaveTextContent(
        language === "ja" ? "1 件は取り込みに失敗" : "1 could not be added",
      );
      expect(focused).toHaveFocus();
      expectFits();
    },
  );
});

describe("SceneInterpretationSection — 年表の候補の行の収まり（U4a）", () => {
  function candidateItem(
    proposalId: string,
    over: Record<string, unknown>,
  ): SceneProposalItem {
    return {
      ...longItem(proposalId),
      rejectedBy: null,
      removedVia: null,
      rejectedAt: null,
      reapproval: { available: false, reason: null },
      ...over,
    } as unknown as SceneProposalItem;
  }
  // The second card has no duplicate note, so its sentence is the heading.
  const CANDIDATE_PAGE: SceneProposalPage = {
    items: [
      candidateItem("c1", {
        existingEvents: [
          { eventId: "e1", reasons: ["same-title", "previously-different"] },
          { eventId: "e2", reasons: ["same-quote"] },
        ],
      }),
      candidateItem("c2", {
        probableDuplicate: "none",
        existingEvents: [
          { eventId: "e3", reasons: ["previously-same"] },
          { eventId: "missing", reasons: ["same-title"] },
        ],
      }),
    ],
    nextCursor: null,
    limit: 20,
  };
  const CANDIDATE_EVENTS = [
    {
      id: "e1",
      title: `${LONG_WORD} 転校生が来て、教室の空気が一変する場面の長い題`,
    },
    { id: "e2", title: "" },
    { id: "e3", title: LONG_WORD },
  ];

  it.each(
    [82, 320].flatMap((width) =>
      (["ja", "en"] as const).map((language) => [width, language] as const),
    ),
  )(
    "幅 %ipx (%s) で、年表の候補の行が幅の外へはみ出さない",
    async (width, language) => {
      await act(async () => {
        await i18next.changeLanguage(language);
      });
      list.mockResolvedValue(CANDIDATE_PAGE);
      listEvents.mockResolvedValue(CANDIDATE_EVENTS);
      render(
        <div data-testid="box" style={{ width, overflow: "visible" }}>
          <SceneInterpretationSection
            projectId="proj"
            sceneId="s1"
            sceneTitleOf={sceneTitleOf}
          />
        </div>,
      );
      fireEvent.click(
        screen.getByRole("button", {
          name:
            language === "ja"
              ? /この場面の解釈/
              : /Interpretations of this scene/i,
        }),
      );
      await screen.findAllByTestId("scene-interpretation-card");
      const rows = await screen.findAllByTestId(
        "scene-interpretation-candidate",
      );
      expect(rows).toHaveLength(3);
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
      expect(rows[0].getBoundingClientRect().width).toBeGreaterThan(0);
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

describe("SceneInterpretationSection — 前と同じ扱いにする（U4d、場面の節）", () => {
  const same = (eventId: string) => ({ eventId, reasons: ["previously-same"] });
  const sameItem = (proposalId: string, eventId: string) =>
    ({
      ...longItem(proposalId),
      rejectedBy: null,
      removedVia: null,
      rejectedAt: null,
      reapproval: { available: false, reason: null },
      existingEvents: [same(eventId)],
    }) as unknown as SceneProposalItem;

  it("shows the button with its count once the whole list is read", async () => {
    const twoSame: SceneProposalPage = {
      items: [sameItem("q1", "e1"), sameItem("q2", "e2")],
      nextCursor: null,
      limit: 20,
    };
    list.mockResolvedValue(twoSame);
    listEvents.mockResolvedValue([
      { id: "e1", title: "転校の日" },
      { id: "e2", title: "教室の朝" },
    ]);
    targetRead = async (ref: unknown) => {
      const { proposalId } = ref as { proposalId: string };
      return {
        kind: "target",
        target: {
          proposal: {
            proposalId,
            revisionId: `${proposalId}-r`,
            application: null,
            latestDecision: null,
            existingEvents: [same(proposalId === "q1" ? "e1" : "e2")],
          },
        },
      };
    };
    const user = userEvent.setup();
    render(
      <SceneInterpretationSection
        projectId="proj"
        sceneId="s1"
        sceneTitleOf={sceneTitleOf}
      />,
    );
    await user.click(screen.getByRole("button", { name: /この場面の解釈/ }));

    const button = await screen.findByRole("button", {
      name: "前と同じ扱いにする（2件）",
    });
    expect(button).toBeEnabled();
    expect(screen.getByText(SAME_BATCH_TEXT.description)).toBeVisible();
  });
});

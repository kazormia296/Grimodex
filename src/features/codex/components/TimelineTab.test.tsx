// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { resolvePhaseContentSeed, TimelineTab } from "./TimelineTab";
import type { CodexEntry } from "@/features/codex/api";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import type { TreeNodeData } from "@/features/tree/treeStore";

function scene(
  id: string,
  sortOrder: string,
  storyTimeOrder: string | null = null,
): TreeNodeData {
  return {
    id,
    projectId: "proj-1",
    parentId: null,
    nodeType: "scene",
    title: id,
    synopsis: null,
    intent: null,
    sortOrder,
    status: null,
    storyTimeOrder,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
  };
}

const mockEntry: CodexEntry = {
  id: "entry-1",
  projectId: "proj-1",
  parentId: null,
  type: "character",
  name: "アリス",
  summary: "主人公",
  content: "{}",
  icon: null,
  aliases: "[]",
  excludedAliases: "[]",
  readings: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: null,
  version: 0,
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
};

const mockPhaseState = {
  phasesByEntry: {} as Record<string, CodexEntryPhase[]>,
  detailOverrides: {},
  globalSceneOrder: new Map<string, number>(),
  sceneTimeIndex: buildSceneTimeIndex([
    scene("scene-1", "a0"),
    scene("scene-2", "a1"),
    scene("scene-3", "a2"),
  ]),
  resolutionMode: "auto" as "reading" | "story" | "auto",
  loadPhasesForEntry: vi.fn().mockResolvedValue(undefined),
  deletePhase: vi.fn().mockResolvedValue(undefined),
  createPhase: vi.fn(),
  updatePhase: vi.fn(),
};

vi.mock("../phaseStore", () => ({
  clearUnverifiedPhaseList: () => undefined,
  hasUnverifiedPhaseList: () => false,
  usePhaseStore: Object.assign(
    (selector: (s: typeof mockPhaseState) => unknown) =>
      selector(mockPhaseState),
    { getState: () => mockPhaseState },
  ),
}));

const mockTreeState = {
  nodes: [],
  activeSceneId: "",
};

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: Object.assign(
    (selector: (s: typeof mockTreeState) => unknown) => selector(mockTreeState),
    { getState: () => mockTreeState },
  ),
}));

describe("TimelineTab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPhaseState.phasesByEntry = {};
    mockPhaseState.globalSceneOrder = new Map();
    mockPhaseState.sceneTimeIndex = buildSceneTimeIndex([
      scene("scene-1", "a0"),
      scene("scene-2", "a1"),
      scene("scene-3", "a2"),
    ]);
    mockPhaseState.loadPhasesForEntry = vi.fn().mockResolvedValue(undefined);
    mockPhaseState.deletePhase = vi.fn().mockResolvedValue(undefined);
    mockPhaseState.resolutionMode = "auto";
    mockTreeState.nodes = [];
    mockTreeState.activeSceneId = "";
  });

  it("過去アンカーの Content seed に未来 Phase を混ぜない", () => {
    const phases: CodexEntryPhase[] = [
      {
        id: "early",
        entryId: "entry-1",
        label: "Early",
        anchorNodeId: "scene-1",
        summaryOverride: null,
        contentOverride: "early-content",
        contextModeOverride: null,
        version: 0,
        createdAt: "2024-01-01T00:00:00Z",
        updatedAt: "2024-01-01T00:00:00Z",
      },
      {
        id: "future",
        entryId: "entry-1",
        label: "Future",
        anchorNodeId: "scene-3",
        summaryOverride: null,
        contentOverride: "future-content",
        contextModeOverride: null,
        version: 0,
        createdAt: "2024-01-02T00:00:00Z",
        updatedAt: "2024-01-02T00:00:00Z",
      },
    ];

    expect(
      resolvePhaseContentSeed({
        phases,
        index: buildSceneTimeIndex([
          scene("scene-1", "a0"),
          scene("scene-2", "a1"),
          scene("scene-3", "a2"),
        ]),
        mode: "reading",
        anchorNodeId: "scene-2",
        baseContent: "base-content",
      }).content,
    ).toBe("early-content");
  });

  it("編集対象より後の同アンカー sibling を Content seed に混ぜない", () => {
    const phases: CodexEntryPhase[] = [
      {
        id: "target",
        entryId: "entry-1",
        label: "Target",
        anchorNodeId: "scene-1",
        summaryOverride: null,
        contentOverride: null,
        contextModeOverride: null,
        version: 0,
        createdAt: "2024-01-01T00:00:00Z",
        updatedAt: "2024-01-01T00:00:00Z",
      },
      {
        id: "later-sibling",
        entryId: "entry-1",
        label: "Later",
        anchorNodeId: "scene-1",
        summaryOverride: null,
        contentOverride: "later-content",
        contextModeOverride: null,
        version: 0,
        createdAt: "2024-01-02T00:00:00Z",
        updatedAt: "2024-01-02T00:00:00Z",
      },
    ];

    expect(
      resolvePhaseContentSeed({
        phases,
        index: buildSceneTimeIndex([scene("scene-1", "a0")]),
        mode: "reading",
        anchorNodeId: "scene-1",
        baseContent: "base-content",
        targetPhaseId: "target",
      }).content,
    ).toBe("base-content");
  });

  it.each([
    ["写す", "非公開の本文"],
    ["写さず、空から書く", "{}"],
    ["やめる", undefined],
  ] as const)("既存の時期に本文を写す前に選ぶ：%s", async (action, value) => {
    const source = {
      id: "source",
      entryId: mockEntry.id,
      label: "最初",
      anchorNodeId: "scene-1",
      summaryOverride: null,
      contentOverride: "非公開の本文",
      contextModeOverride: "hidden",
      version: 1,
      createdAt: mockEntry.createdAt,
      updatedAt: mockEntry.updatedAt,
    };
    const target = {
      ...source,
      id: "target",
      label: "続き",
      anchorNodeId: "scene-2",
      contentOverride: null,
      contextModeOverride: "always",
    };
    mockPhaseState.phasesByEntry[mockEntry.id] = [source, target];
    mockPhaseState.updatePhase.mockResolvedValue(target);
    render(<TimelineTab entry={mockEntry} />);
    fireEvent.click(
      screen.getByText("続き").parentElement!.querySelector("button")!,
    );
    const content = screen.getAllByRole("checkbox")[1]!;
    const save = screen.getByRole("button", { name: "保存" });
    fireEvent.click(content);
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: action }));
    expect(mockPhaseState.updatePhase).not.toHaveBeenCalled();
    fireEvent.click(save);
    if (value === undefined) {
      expect(content).not.toBeChecked();
      expect(mockPhaseState.updatePhase).not.toHaveBeenCalled();
    } else {
      await waitFor(() =>
        expect(mockPhaseState.updatePhase).toHaveBeenCalledWith(
          target.id,
          { contentOverride: value },
          { comparedRow: target },
        ),
      );
    }
  });

  it("フェーズなし時に説明テキストが表示される", async () => {
    mockPhaseState.phasesByEntry = { "entry-1": [] };
    render(<TimelineTab entry={mockEntry} />);
    await waitFor(() => {
      expect(
        screen.getByText("フェーズが設定されていません。"),
      ).toBeInTheDocument();
    });
  });

  it("「Add phase」ボタンが存在する", async () => {
    mockPhaseState.phasesByEntry = { "entry-1": [] };
    render(<TimelineTab entry={mockEntry} />);
    await waitFor(() => {
      expect(screen.getAllByText("フェーズを追加").length).toBeGreaterThan(0);
    });
  });

  it("PhaseDialog の autoFocus 後も追加トリガへフォーカスを戻す", async () => {
    mockPhaseState.phasesByEntry = { "entry-1": [] };
    render(<TimelineTab entry={mockEntry} />);

    const opener = await screen.findByRole("button", {
      name: "フェーズを追加",
    });
    opener.focus();
    fireEvent.click(opener);

    const phaseLabel = await screen.findByPlaceholderText(/追放後/);
    await waitFor(() => expect(phaseLabel).toHaveFocus());

    fireEvent.click(screen.getByRole("button", { name: /キャンセル|Cancel/ }));
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("マウント時にloadPhasesForEntryが呼ばれる", async () => {
    render(<TimelineTab entry={mockEntry} />);
    await waitFor(() => {
      expect(mockPhaseState.loadPhasesForEntry).toHaveBeenCalledWith("entry-1");
    });
  });

  it("フェーズがある場合にBase stateとフェーズラベルが表示される", async () => {
    mockPhaseState.globalSceneOrder = new Map([["scene-1", 0]]);
    mockPhaseState.phasesByEntry = {
      "entry-1": [
        {
          id: "phase-1",
          entryId: "entry-1",
          label: "変身後",
          anchorNodeId: "scene-1",
          summaryOverride: "変身した",
          contentOverride: null,
          contextModeOverride: null,
          version: 0,
          createdAt: "2024-01-01T00:00:00Z",
          updatedAt: "2024-01-01T00:00:00Z",
        },
      ],
    };
    render(<TimelineTab entry={mockEntry} />);
    await waitFor(() => {
      expect(screen.getByText("基本状態")).toBeInTheDocument();
      expect(screen.getByText("変身後")).toBeInTheDocument();
    });
  });

  it("base と Phase の概要を平文で表示する", () => {
    mockPhaseState.phasesByEntry = {
      "entry-1": [
        {
          id: "phase-1",
          entryId: "entry-1",
          label: "テスト Phase",
          anchorNodeId: "scene-1",
          summaryOverride: summaryDocFromPlain("一行目"),
          contentOverride: null,
          contextModeOverride: null,
          version: 0,
          createdAt: mockEntry.createdAt,
          updatedAt: mockEntry.updatedAt,
        },
      ],
    };
    const { container } = render(
      <TimelineTab
        entry={{ ...mockEntry, summary: summaryDocFromPlain("テストの概要") }}
      />,
    );

    expect(screen.getByText("テストの概要")).toBeInTheDocument();
    expect(screen.getByText("「一行目」")).toBeInTheDocument();
    expect(container.textContent).not.toContain('"type":"doc"');
  });

  it.each([null, summaryDocFromPlain('{"type":"doc"}')])(
    "継承・上書きの表示と露出文字数が一致する (%s)",
    (summaryOverride) => {
      const plain = '{"type":"doc"}';
      mockPhaseState.phasesByEntry = {
        "entry-1": [
          {
            id: "p",
            entryId: "entry-1",
            label: "P",
            anchorNodeId: "scene-1",
            summaryOverride,
            contentOverride: null,
            contextModeOverride: null,
            version: 0,
            createdAt: mockEntry.createdAt,
            updatedAt: mockEntry.updatedAt,
          },
        ],
      };
      render(
        <TimelineTab
          entry={{
            ...mockEntry,
            summary: summaryDocFromPlain(summaryOverride ? "別" : plain),
          }}
        />,
      );
      expect(
        screen.getByText(summaryOverride ? `「${plain}」` : plain),
      ).toBeInTheDocument();
      expect(screen.getByTestId("phase-exposure-ai")).toHaveTextContent(
        `(〜${plain.length} 文字)`,
      );
    },
  );

  describe("現在地マーカー", () => {
    const makePhase = (
      id: string,
      label: string,
      anchor: string,
    ): CodexEntryPhase => ({
      id,
      entryId: "entry-1",
      label,
      anchorNodeId: anchor,
      summaryOverride: null,
      contentOverride: null,
      contextModeOverride: null,
      version: 0,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    });

    it("activeScene が phase アンカー上の時は ▶ 行を出さず ◉ のみ", async () => {
      mockPhaseState.globalSceneOrder = new Map([
        ["scene-1", 0],
        ["scene-2", 1],
      ]);
      mockPhaseState.phasesByEntry = {
        "entry-1": [makePhase("phase-1", "変身後", "scene-2")],
      };
      mockTreeState.nodes = [
        { id: "scene-2", title: "対決", nodeType: "scene" } as never,
      ];
      mockTreeState.activeSceneId = "scene-2";

      render(<TimelineTab entry={mockEntry} />);
      await waitFor(() => {
        expect(screen.getByText("変身後")).toBeInTheDocument();
      });
      expect(screen.queryByText(/現在地:/)).not.toBeInTheDocument();
      expect(
        screen.queryByText("シーン未選択 — Base を適用中"),
      ).not.toBeInTheDocument();
    });

    it("activeScene が phase アンカー間にいる時は ▶ ここ 行が出る", async () => {
      mockPhaseState.globalSceneOrder = new Map([
        ["scene-1", 0],
        ["scene-2", 1],
        ["scene-3", 2],
      ]);
      mockPhaseState.phasesByEntry = {
        "entry-1": [
          makePhase("phase-1", "出会い", "scene-1"),
          makePhase("phase-2", "変身後", "scene-3"),
        ],
      };
      mockTreeState.nodes = [
        { id: "scene-2", title: "夜の街", nodeType: "scene" } as never,
      ];
      mockTreeState.activeSceneId = "scene-2";

      render(<TimelineTab entry={mockEntry} />);
      await waitFor(() => {
        expect(screen.getByText("現在地: 夜の街")).toBeInTheDocument();
      });
    });

    it("activeScene が最終 phase より後にいる時は ▶ ここ 行が末尾に出る", async () => {
      mockPhaseState.globalSceneOrder = new Map([
        ["scene-1", 0],
        ["scene-2", 1],
      ]);
      mockPhaseState.phasesByEntry = {
        "entry-1": [makePhase("phase-1", "出会い", "scene-1")],
      };
      mockTreeState.nodes = [
        { id: "scene-2", title: "終章", nodeType: "scene" } as never,
      ];
      mockTreeState.activeSceneId = "scene-2";

      render(<TimelineTab entry={mockEntry} />);
      await waitFor(() => {
        expect(screen.getByText("現在地: 終章")).toBeInTheDocument();
      });
    });

    it("activeSceneId が未設定なら Scene 文脈なし pill が出る", async () => {
      mockPhaseState.globalSceneOrder = new Map([["scene-1", 0]]);
      mockPhaseState.phasesByEntry = {
        "entry-1": [makePhase("phase-1", "出会い", "scene-1")],
      };
      mockTreeState.nodes = [];
      mockTreeState.activeSceneId = "";

      render(<TimelineTab entry={mockEntry} />);
      await waitFor(() => {
        expect(
          screen.getByText("シーン未選択 — Base を適用中"),
        ).toBeInTheDocument();
      });
      expect(screen.queryByText(/現在地:/)).not.toBeInTheDocument();
    });

    it("resolutionMode に応じた順序バッジが表示される", async () => {
      mockPhaseState.globalSceneOrder = new Map([["scene-1", 0]]);
      mockPhaseState.phasesByEntry = {
        "entry-1": [makePhase("phase-1", "出会い", "scene-1")],
      };
      mockPhaseState.resolutionMode = "story";

      render(<TimelineTab entry={mockEntry} />);
      await waitFor(() => {
        expect(screen.getByText("順序: 作中時間順")).toBeInTheDocument();
      });
    });

    it("activeSceneId が globalSceneOrder に無い（削除済み）時も pill が出る", async () => {
      mockPhaseState.globalSceneOrder = new Map([["scene-1", 0]]);
      mockPhaseState.phasesByEntry = {
        "entry-1": [makePhase("phase-1", "出会い", "scene-1")],
      };
      mockTreeState.nodes = [];
      mockTreeState.activeSceneId = "scene-deleted";

      render(<TimelineTab entry={mockEntry} />);
      await waitFor(() => {
        expect(
          screen.getByText("シーン未選択 — Base を適用中"),
        ).toBeInTheDocument();
      });
    });

    it("mixed auto では未来 Phase を active にしない", async () => {
      mockPhaseState.sceneTimeIndex = buildSceneTimeIndex([
        scene("scene-1", "a0"),
        scene("scene-8", "a1", "a0"),
      ]);
      mockPhaseState.phasesByEntry = {
        "entry-1": [makePhase("future", "未来の姿", "scene-8")],
      };
      mockTreeState.nodes = [
        { id: "scene-1", title: "冒頭", nodeType: "scene" } as never,
        { id: "scene-8", title: "第8章", nodeType: "scene" } as never,
      ];
      mockTreeState.activeSceneId = "scene-1";

      render(<TimelineTab entry={mockEntry} />);
      await waitFor(() => {
        expect(screen.getByText("現在地: 冒頭")).toBeInTheDocument();
      });
      expect(screen.getByText("未来の姿")).not.toHaveClass("text-primary");
    });
  });

  describe("Exposure breakdown", () => {
    const makePhase = (
      id: string,
      label: string,
      anchor: string,
      contextModeOverride: string | null = null,
    ): CodexEntryPhase => ({
      id,
      entryId: "entry-1",
      label,
      anchorNodeId: anchor,
      summaryOverride: null,
      contentOverride: null,
      contextModeOverride,
      version: 0,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    });

    it("Phase が AI 露出だけのときは AI 露出件数のバッジが出る", async () => {
      mockPhaseState.globalSceneOrder = new Map([
        ["scene-1", 0],
        ["scene-2", 1],
      ]);
      mockPhaseState.phasesByEntry = {
        "entry-1": [
          makePhase("p1", "A", "scene-1"),
          makePhase("p2", "B", "scene-2"),
        ],
      };
      render(<TimelineTab entry={mockEntry} />);
      await waitFor(() => {
        expect(screen.getByTestId("phase-exposure-ai")).toHaveTextContent("2");
      });
    });

    it("hidden Phase だけを自動除外として数え、その次の Phase は AI 露出に数える", async () => {
      mockPhaseState.globalSceneOrder = new Map([
        ["scene-1", 0],
        ["scene-2", 1],
        ["scene-3", 2],
      ]);
      mockPhaseState.phasesByEntry = {
        "entry-1": [
          makePhase("p1", "A", "scene-1"),
          makePhase("p2", "B", "scene-2", "hidden"),
          makePhase("p3", "C", "scene-3"),
        ],
      };
      render(<TimelineTab entry={mockEntry} />);
      await waitFor(() => {
        expect(screen.getByTestId("phase-exposure-ai")).toHaveTextContent("2");
        expect(screen.getByTestId("phase-exposure-wiki")).toHaveTextContent(
          "1",
        );
      });
    });

    it("Phase が無い時はバッジが出ない", async () => {
      mockPhaseState.phasesByEntry = { "entry-1": [] };
      render(<TimelineTab entry={mockEntry} />);
      await waitFor(() => {
        expect(
          screen.getByText("フェーズが設定されていません。"),
        ).toBeInTheDocument();
      });
      expect(screen.queryByTestId("phase-exposure-ai")).not.toBeInTheDocument();
    });
  });

  describe("起点を失った Phase", () => {
    const makePhase = (
      id: string,
      label: string,
      anchor: string | null,
      contextModeOverride: string | null = "hidden",
    ): CodexEntryPhase => ({
      id,
      entryId: "entry-1",
      label,
      anchorNodeId: anchor,
      summaryOverride: null,
      contentOverride: null,
      contextModeOverride,
      version: 0,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    });
    const BANNER = "orphaned-hiding-phase-notice-timeline";

    it.each(["hidden", "unknown-mode"])(
      "起点を失った %s の Phase に警告帯は出ず、行で未適用を知らせる",
      async (mode) => {
        mockPhaseState.phasesByEntry = {
          "entry-1": [makePhase("p1", "正体の露見", null, mode)],
        };
        render(<TimelineTab entry={mockEntry} />);
        await screen.findByText("正体の露見");
        expect(screen.queryByTestId(BANNER)).not.toBeInTheDocument();
        expect(
          screen.getByTestId("orphaned-phase-row-reason"),
        ).toHaveTextContent("この Phase は適用されていません。");
      },
    );

    it("起点の選び直しで読む順に戻れば行の未適用表示が消える", async () => {
      const orphan = makePhase("p1", "直す前", null);
      mockPhaseState.phasesByEntry = { "entry-1": [orphan] };
      const { rerender } = render(<TimelineTab entry={mockEntry} />);
      expect(
        await screen.findByTestId("orphaned-phase-row-reason"),
      ).toBeInTheDocument();
      mockPhaseState.phasesByEntry = {
        "entry-1": [{ ...orphan, anchorNodeId: "scene-3" }],
      };
      rerender(<TimelineTab entry={mockEntry} />);
      await waitFor(() =>
        expect(
          screen.queryByTestId("orphaned-phase-row-reason"),
        ).not.toBeInTheDocument(),
      );
    });

    it("suppress・mentioned・always など「見せない」でない Phase は警告帯を出さず、行は『適用されていません』にとどめて『AI に渡りません』と書かない", async () => {
      mockPhaseState.phasesByEntry = {
        "entry-1": [
          makePhase("p1", "抑制", null, "suppress"),
          makePhase("p2", "常時", "scene-archived", "always"),
          makePhase("p3", "本文だけ", null, null),
        ],
      };
      render(<TimelineTab entry={mockEntry} />);
      await screen.findByText("抑制");
      expect(screen.queryByTestId(BANNER)).not.toBeInTheDocument();
      const reasons = screen.getAllByTestId("orphaned-phase-row-reason");
      expect(reasons).toHaveLength(3);
      expect(reasons[0]).toHaveTextContent(
        "起点の場面が外れています（場面を戻しても自動では戻りません）。この Phase は適用されていません。",
      );
      expect(reasons[1]).toHaveTextContent(
        "起点の場面が見つかりません（アーカイブ中の可能性があります。アーカイブ中なら、解除すると起点の場面が戻ります）。この Phase は適用されていません。",
      );
      for (const r of reasons)
        expect(r).not.toHaveTextContent("AI に渡りません");
    });

    it("hidden と suppress の未適用表示は起点の状態で 2 通りに分かれ、編集・削除の案内が付く", async () => {
      mockPhaseState.phasesByEntry = {
        "entry-1": [
          makePhase("p1", "NH", null, "hidden"),
          makePhase("p2", "NO", null, "suppress"),
          makePhase("p3", "MH", "scene-archived", "hidden"),
          makePhase("p4", "MO", "scene-archived", "suppress"),
        ],
      };
      render(<TimelineTab entry={mockEntry} />);
      await screen.findByText("NH");
      const reasons = screen
        .getAllByTestId("orphaned-phase-row-reason")
        .map((e) => e.textContent);
      expect(reasons).toEqual([
        "起点の場面が外れています（場面を戻しても自動では戻りません）。この Phase は適用されていません。",
        "起点の場面が外れています（場面を戻しても自動では戻りません）。この Phase は適用されていません。",
        "起点の場面が見つかりません（アーカイブ中の可能性があります。アーカイブ中なら、解除すると起点の場面が戻ります）。この Phase は適用されていません。",
        "起点の場面が見つかりません（アーカイブ中の可能性があります。アーカイブ中なら、解除すると起点の場面が戻ります）。この Phase は適用されていません。",
      ]);
      expect(
        screen.getAllByText(
          "鉛筆で起点の場面を選び直すか、ごみ箱で Phase を削除してください。",
        ),
      ).toHaveLength(4);
    });

    it("場面を解決できない間（index が空）はアンカーシーン未設定と表示する", async () => {
      mockPhaseState.sceneTimeIndex = buildSceneTimeIndex([]);
      mockPhaseState.phasesByEntry = {
        "entry-1": [makePhase("p1", "ロード中", null)],
      };
      render(<TimelineTab entry={mockEntry} />);
      await screen.findByText("ロード中");
      expect(screen.queryByTestId(BANNER)).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("orphaned-phase-row-reason"),
      ).not.toBeInTheDocument();
      expect(screen.getByText("アンカーシーン未設定")).toBeInTheDocument();
    });

    it("鉛筆で開く PhaseDialog は、読む順にある場面だけを選べ、起点を失った Phase は場面の選び直しまで保存できない", async () => {
      mockTreeState.nodes = [
        { id: "scene-1", title: "第1場", nodeType: "scene" } as never,
        {
          id: "scene-archived",
          title: "しまった場面",
          nodeType: "scene",
        } as never,
      ];
      mockPhaseState.phasesByEntry = {
        "entry-1": [makePhase("p1", "古い起点", "scene-archived")],
      };
      Object.assign(mockPhaseState, { detailOverrides: {} });
      render(<TimelineTab entry={mockEntry} />);
      await screen.findByText("古い起点");
      const pencil = screen
        .getAllByRole("button")
        .find((b) => b.querySelector(".lucide-pencil"));
      fireEvent.click(pencil!);
      const select = document.querySelectorAll("select")[0];
      expect(
        [...select.querySelectorAll("option")].map((o) => o.value),
      ).toEqual(["", "scene-1"]);
      expect(
        screen.getByTestId("phase-dialog-anchor-missing"),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /保存|Save/ })).toBeDisabled();
    });

    it("削除確認の括弧に、見つからない場面の生の id を出さない", async () => {
      mockPhaseState.phasesByEntry = {
        "entry-1": [makePhase("p1", "古い起点", "scene-secret-id")],
      };
      render(<TimelineTab entry={mockEntry} />);
      await screen.findByText("古い起点");
      const trash = screen
        .getAllByRole("button")
        .filter((b) => b.querySelector(".lucide-trash-2"));
      fireEvent.click(trash[0]);
      await screen.findByText("このフェーズを削除しますか？");
      expect(
        screen.getByText(/「古い起点」（場面が見つかりません）/),
      ).toBeInTheDocument();
      expect(document.body.textContent).not.toContain("scene-secret-id");
    });
  });
});

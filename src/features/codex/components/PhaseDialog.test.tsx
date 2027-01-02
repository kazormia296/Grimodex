// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { PhaseEntryWriteUnverifiedError } from "../phaseExclusion";
import { PhaseDialog } from "./PhaseDialog";
import { readUiState } from "@/help/uiState";

const mockCreatePhase = vi.fn().mockResolvedValue(undefined);
const mockUpdatePhase = vi.fn().mockResolvedValue({});

const mockPhaseState = {
  createPhase: mockCreatePhase,
  updatePhase: mockUpdatePhase,
  phasesByEntry: {} as Record<string, unknown[]>,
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
  nodes: [
    {
      id: "scene-1",
      title: "シーン1",
      nodeType: "scene",
    },
  ],
};

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: Object.assign(
    (selector: (s: typeof mockTreeState) => unknown) => selector(mockTreeState),
    { getState: () => mockTreeState },
  ),
}));

describe("PhaseDialog: AI 露出設定が主役化されている", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("ダイアログの役割と見出し名を持ち、概要欄を識別できる", () => {
    render(<PhaseDialog entryId="entry-1" phase={null} onClose={() => {}} />);

    const heading = screen.getByRole("heading", { name: /フェーズ|phase/i });
    const dialog = screen.getByRole("dialog", {
      name: heading.textContent ?? "",
    });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toContainElement(heading);
    fireEvent.click(screen.getByRole("checkbox", { name: "概要" }));
    const summary = screen.getByTestId("phase-dialog-summary");
    expect(summary).toBeInTheDocument();
    summary.focus();
    expect(readUiState().focusedPanel?.id).not.toBe("editor");
  });

  it("AI 露出のセクションが Override fields より前に登場する", () => {
    render(<PhaseDialog entryId="entry-1" phase={null} onClose={() => {}} />);

    const aiSection = screen.getByTestId("phase-dialog-ai-exposure");
    const overrideSection = screen.getByTestId("phase-dialog-overrides");
    // DOM 上の出現順序
    expect(
      aiSection.compareDocumentPosition(overrideSection) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("AI 露出は select として独立表示される（チェックボックスの裏ではない）", () => {
    render(<PhaseDialog entryId="entry-1" phase={null} onClose={() => {}} />);
    const select = screen.getByTestId(
      "phase-dialog-ai-exposure-select",
    ) as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    // 5 options: default + 4 modes
    expect(select.querySelectorAll("option").length).toBe(5);
  });

  it("AI 露出 select の初期値は 'デフォルト維持' (空文字)", () => {
    render(<PhaseDialog entryId="entry-1" phase={null} onClose={() => {}} />);
    const select = screen.getByTestId(
      "phase-dialog-ai-exposure-select",
    ) as HTMLSelectElement;
    expect(select.value).toBe("");
  });

  it("AI 露出だけ変更 → contextModeOverride のみで submit 可能", async () => {
    render(<PhaseDialog entryId="entry-1" phase={null} onClose={() => {}} />);
    fireEvent.change(screen.getByPlaceholderText(/追放後/), {
      target: { value: "死亡" },
    });
    // anchor scene
    const anchorSelect = document.querySelectorAll("select")[0];
    fireEvent.change(anchorSelect, { target: { value: "scene-1" } });
    // AI 露出
    fireEvent.change(screen.getByTestId("phase-dialog-ai-exposure-select"), {
      target: { value: "hidden" },
    });

    const save = screen.getByRole("button", { name: /保存|Save/ });
    expect(save).not.toBeDisabled();
    fireEvent.click(save);

    await waitFor(() => {
      expect(mockCreatePhase).toHaveBeenCalledWith(
        expect.objectContaining({
          entryId: "entry-1",
          label: "死亡",
          anchorNodeId: "scene-1",
          contextModeOverride: "hidden",
          summaryOverride: null,
          contentOverride: null,
        }),
      );
    });
  });

  it("作成後に読み直せない時は入力を残し、保存を押し直しても二重に作成しない", async () => {
    mockCreatePhase.mockRejectedValueOnce(
      new PhaseEntryWriteUnverifiedError("phase", 1, new Error("read")),
    );
    const onClose = vi.fn();
    render(<PhaseDialog entryId="entry-1" onClose={onClose} />);
    fireEvent.change(screen.getByPlaceholderText(/追放後/), {
      target: { value: "死亡" },
    });
    fireEvent.change(document.querySelectorAll("select")[0], {
      target: { value: "scene-1" },
    });
    fireEvent.change(screen.getByTestId("phase-dialog-ai-exposure-select"), {
      target: { value: "hidden" },
    });
    const save = screen.getByRole("button", { name: "保存" });
    fireEvent.click(save);
    await waitFor(() => expect(save).toHaveTextContent(/^保存$/));
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(mockCreatePhase).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("死亡")).toBeInTheDocument();
  });

  it("AI 露出デフォルト + summary/content 上書きなし → submit ブロック", () => {
    render(<PhaseDialog entryId="entry-1" phase={null} onClose={() => {}} />);
    fireEvent.change(screen.getByPlaceholderText(/追放後/), {
      target: { value: "死亡" },
    });
    const anchorSelect = document.querySelectorAll("select")[0];
    fireEvent.change(anchorSelect, { target: { value: "scene-1" } });

    const save = screen.getByRole("button", { name: /保存|Save/ });
    expect(save).toBeDisabled();
  });

  it("Detail-only Phase: existingDetailOverrideCount > 0 なら root override 無しでも保存できる", async () => {
    render(
      <PhaseDialog
        entryId="entry-1"
        phase={{
          id: "phase-1",
          entryId: "entry-1",
          label: "詳細のみ",
          anchorNodeId: "scene-1",
          summaryOverride: null,
          contentOverride: null,
          contextModeOverride: null,
          version: 2,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        }}
        onClose={() => {}}
        existingDetailOverrideCount={2}
      />,
    );

    const save = screen.getByRole("button", { name: /保存|Save/ });
    expect(save).not.toBeDisabled();
    fireEvent.change(screen.getByDisplayValue("詳細のみ"), {
      target: { value: "詳細だけ" },
    });
    fireEvent.click(save);

    await waitFor(() => {
      expect(mockUpdatePhase).toHaveBeenCalledWith(
        "phase-1",
        { label: "詳細だけ" },
        { comparedRow: expect.objectContaining({ id: "phase-1", version: 2 }) },
      );
    });
  });

  it("新規 Content は選択したアンカー時点の解決値を保存する", async () => {
    const resolveCurrentContent = vi.fn((anchorNodeId: string) => ({
      content: `${anchorNodeId}-resolved-content`,
      contentSource: {
        id: "earlier",
        entryId: "entry-1",
        label: "起点",
        anchorNodeId,
        summaryOverride: null,
        contentOverride: `${anchorNodeId}-resolved-content`,
        contextModeOverride: "hidden",
        version: 1,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    }));
    render(
      <PhaseDialog
        entryId="entry-1"
        phase={null}
        onClose={() => {}}
        resolveCurrentContent={resolveCurrentContent}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText(/追放後/), {
      target: { value: "過去の状態" },
    });
    fireEvent.change(document.querySelectorAll("select")[0], {
      target: { value: "scene-1" },
    });
    fireEvent.click(screen.getAllByRole("checkbox")[1]);
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));

    await waitFor(() => {
      expect(resolveCurrentContent).toHaveBeenCalledWith("scene-1", undefined);
      expect(mockCreatePhase).toHaveBeenCalledWith(
        expect.objectContaining({
          anchorNodeId: "scene-1",
          contentOverride: "scene-1-resolved-content",
        }),
      );
    });
  });

  it("既存 Phase 編集時、contextModeOverride 値が select に復元される", () => {
    render(
      <PhaseDialog
        entryId="entry-1"
        phase={{
          id: "p1",
          entryId: "entry-1",
          label: "Wiki only",
          anchorNodeId: "scene-1",
          summaryOverride: null,
          contentOverride: null,
          contextModeOverride: "hidden",
          version: 0,
          createdAt: "2024-01-01T00:00:00Z",
          updatedAt: "2024-01-01T00:00:00Z",
        }}
        onClose={() => {}}
      />,
    );
    const select = screen.getByTestId(
      "phase-dialog-ai-exposure-select",
    ) as HTMLSelectElement;
    expect(select.value).toBe("hidden");
  });
});

describe("PhaseDialog: 起点の場面を失った Phase の編集（DR-MP4-46、回復の穴）", () => {
  const orphan = {
    id: "p-orphan",
    entryId: "entry-1",
    label: "孤児",
    anchorNodeId: "scene-gone",
    summaryOverride: null,
    contentOverride: null,
    contextModeOverride: "hidden",
    version: 0,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  const renderDialog = (
    props: Partial<React.ComponentProps<typeof PhaseDialog>> = {},
  ) =>
    render(
      <PhaseDialog
        entryId="entry-1"
        phase={orphan}
        onClose={() => {}}
        {...props}
      />,
    );
  const anchorSelect = () =>
    document.querySelectorAll("select")[0] as HTMLSelectElement;

  // 直す前は、この Phase を場面を選び直さないまま保存でき（updatePhase が
  // anchorNodeId: "scene-gone" で呼ばれ）、起点が失われたまま残った（実行で確認済み）。
  it("起点が選択肢に無い Phase は、場面を選び直すまで保存できず、理由が欄の下に出る", () => {
    renderDialog();
    expect(screen.getByRole("button", { name: /保存|Save/ })).toBeDisabled();
    expect(anchorSelect().value).toBe("");
    expect(screen.getByTestId("phase-dialog-anchor-missing")).toHaveTextContent(
      "この Phase の起点の場面は見つかりません。場面を選び直してください（アーカイブ中の場面なら、先にアーカイブを解除すると元の起点が使えます。ここで保存すると、元の起点は置き換わります）。",
    );
  });

  it("場面を選び直すと保存でき、その場面で更新される。理由は消える", async () => {
    renderDialog();
    fireEvent.change(anchorSelect(), { target: { value: "scene-1" } });
    expect(
      screen.queryByTestId("phase-dialog-anchor-missing"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
    await waitFor(() => {
      expect(mockUpdatePhase).toHaveBeenCalledWith(
        "p-orphan",
        expect.objectContaining({ anchorNodeId: "scene-1" }),
        { comparedRow: orphan },
      );
    });
  });

  it("起点が今も選べる Phase は今までどおり（初期値のまま保存でき、理由は出ない）", async () => {
    const onClose = vi.fn();
    renderDialog({ phase: { ...orphan, anchorNodeId: "scene-1" }, onClose });
    expect(anchorSelect().value).toBe("scene-1");
    expect(
      screen.queryByTestId("phase-dialog-anchor-missing"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
    // 何も変えていないので、書かずに閉じる。
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockUpdatePhase).not.toHaveBeenCalled();
  });

  it("tree の nodes がまだ空のあいだは、起点が無いとは判断せず、保存済みの起点を初期値のままにする", () => {
    mockTreeState.nodes = [];
    try {
      renderDialog();
      expect(
        screen.queryByTestId("phase-dialog-anchor-missing"),
      ).not.toBeInTheDocument();
    } finally {
      mockTreeState.nodes = [
        { id: "scene-1", title: "シーン1", nodeType: "scene" },
      ];
    }
  });

  it("isSelectableAnchor を渡すと、選べる場面を読む順にあるものだけに絞り、絞りから外れた起点は初期値にしない", () => {
    mockTreeState.nodes = [
      { id: "scene-1", title: "シーン1", nodeType: "scene" },
      { id: "scene-arch", title: "しまった場面", nodeType: "scene" },
    ];
    try {
      renderDialog({
        phase: { ...orphan, anchorNodeId: "scene-arch" },
        isSelectableAnchor: (id) => id === "scene-1",
      });
      const options = [...anchorSelect().querySelectorAll("option")].map(
        (o) => o.value,
      );
      expect(options).toEqual(["", "scene-1"]);
      expect(anchorSelect().value).toBe("");
      expect(screen.getByRole("button", { name: /保存|Save/ })).toBeDisabled();
      expect(
        screen.getByTestId("phase-dialog-anchor-missing"),
      ).toBeInTheDocument();
    } finally {
      mockTreeState.nodes = [
        { id: "scene-1", title: "シーン1", nodeType: "scene" },
      ];
    }
  });

  it("isSelectableAnchor が無ければ全ての場面が並ぶ（既定の挙動）", () => {
    mockTreeState.nodes = [
      { id: "scene-1", title: "シーン1", nodeType: "scene" },
      { id: "scene-2", title: "シーン2", nodeType: "scene" },
      { id: "folder-1", title: "章", nodeType: "folder" },
    ];
    try {
      renderDialog({ phase: null });
      const options = [...anchorSelect().querySelectorAll("option")].map(
        (o) => o.value,
      );
      expect(options).toEqual(["", "scene-1", "scene-2"]);
    } finally {
      mockTreeState.nodes = [
        { id: "scene-1", title: "シーン1", nodeType: "scene" },
      ];
    }
  });
});

describe("PhaseDialog: 開いている間に保存された文を戻さない", () => {
  const phase = {
    id: "p-keep",
    entryId: "entry-1",
    label: "P",
    anchorNodeId: "scene-1",
    summaryOverride: "summary at open" as string | null,
    contentOverride: "content at open" as string | null,
    contextModeOverride: null,
    version: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockPhaseState.phasesByEntry = {};
  });

  const onClose = vi.fn();
  const open = (over: Partial<typeof phase> = {}) =>
    render(
      <PhaseDialog
        entryId="entry-1"
        phase={{ ...phase, ...over }}
        onClose={onClose}
        resolveCurrentContent={() => ({ content: "seed", contentSource: null })}
      />,
    );
  const save = async () => {
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
    await waitFor(() => expect(mockUpdatePhase).toHaveBeenCalledOnce());
    return mockUpdatePhase.mock.calls[0]![1] as Record<string, unknown>;
  };
  // 上書きのチェックは、概要・本文の順。
  const toggle = (index: 0 | 1) =>
    fireEvent.click(screen.getAllByRole("checkbox")[index]!);

  it("本文と概要に触れなければ、どちらも送らない", async () => {
    open();
    fireEvent.change(screen.getByDisplayValue("P"), {
      target: { value: "renamed" },
    });
    const sent = await save();
    expect(Object.keys(sent)).toEqual(["label"]);
    expect(sent).not.toHaveProperty("summaryOverride");
    expect(sent).not.toHaveProperty("contentOverride");
  });

  it("概要を直した時は概要だけを送る", async () => {
    open();
    fireEvent.change(screen.getByDisplayValue("summary at open"), {
      target: { value: "edited" },
    });
    const sent = await save();
    expect(sent.summaryOverride).toBe("edited");
    expect(sent).not.toHaveProperty("contentOverride");
  });

  it.each([
    [0, "summaryOverride"],
    [1, "contentOverride"],
  ] as const)("上書きを外すと null を送る（%s）", async (index, field) => {
    open();
    toggle(index);
    expect((await save())[field]).toBeNull();
  });

  it("本文の上書きを足すと、起点の時点の本文を送る", async () => {
    open({ contentOverride: null });
    toggle(1);
    expect((await save()).contentOverride).toBe("seed");
  });

  it("保存の再試行で出所が替わった時は選び直し、閉じてもほかの入力は残す", async () => {
    const dialog = (id: string) => (
      <PhaseDialog
        entryId={phase.entryId}
        phase={{ ...phase, contentOverride: null }}
        onClose={onClose}
        resolveCurrentContent={() => ({
          content: "起点の本文",
          contentSource: { ...phase, id, contextModeOverride: "hidden" },
        })}
      />
    );
    const view = render(dialog("first"));
    mockUpdatePhase.mockResolvedValueOnce(null);
    fireEvent.change(screen.getByDisplayValue("P"), {
      target: { value: "編集中" },
    });
    toggle(1);
    fireEvent.click(screen.getByRole("button", { name: "写す" }));
    expect((await save()).contentOverride).toBe("起点の本文");
    view.rerender(dialog("second"));
    const cancel = screen.getByRole("button", { name: "やめる" });
    fireEvent.keyDown(cancel, { key: "Escape" });
    expect(screen.getByDisplayValue("編集中")).toBeInTheDocument();
    expect(screen.getAllByRole("checkbox")[1]).not.toBeChecked();
    expect(mockUpdatePhase).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("足す前に本文の上書きが保存されていれば、送らずに残す", async () => {
    open({ contentOverride: null });
    mockPhaseState.phasesByEntry = {
      "entry-1": [{ ...phase, contentOverride: "typed elsewhere" }],
    };
    toggle(1);
    // ほかに変えた項目は無いので、書かずに閉じる。
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockUpdatePhase).not.toHaveBeenCalled();
  });
});

// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
import {
  summaryDocFromPlain,
  summaryPlain,
} from "@/../electron/shared/summaryDocument";
import i18n from "@/lib/i18n";
import { PhaseDialog } from "./PhaseDialog";

const summaryPlaceholder = "このフェーズ以降の概要...";
const summaryEditor = () =>
  (
    screen.getByRole("textbox", { name: "概要" }) as HTMLElement & {
      editor: Editor;
    }
  ).editor;
const marked = (model = "synthetic/model") => ({
  type: "authorship",
  attrs: {
    source: "ai",
    model,
    timestamp: "2026-01-01T00:00:00Z",
    traceId: "trace-1",
  },
});
const storedDocument = (model?: string) =>
  JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "  AB", marks: [marked(model)] },
          { type: "hardBreak" },
          { type: "text", text: "C" },
        ],
      },
      { type: "paragraph" },
      { type: "paragraph", content: [{ type: "text", text: "D  " }] },
    ],
  });

const mockCreatePhase = vi.fn().mockResolvedValue(undefined);
const mockUpdatePhase = vi.fn().mockResolvedValue({});

const mockPhaseState = {
  createPhase: mockCreatePhase,
  updatePhase: mockUpdatePhase,
  phasesByEntry: {} as Record<string, unknown[]>,
};

vi.mock("../phaseStore", () => ({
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
    mockPhaseState.phasesByEntry = {};
  });

  it("AI 露出のセクションが Override fields より前に登場する", () => {
    render(
      <PhaseDialog
        entryId="entry-1"
        phase={null}
        onClose={() => {}}
        resolveCurrentContent={() => "{}"}
      />,
    );

    const aiSection = screen.getByTestId("phase-dialog-ai-exposure");
    const overrideSection = screen.getByTestId("phase-dialog-overrides");
    // DOM 上の出現順序
    expect(
      aiSection.compareDocumentPosition(overrideSection) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("AI 露出は select として独立表示される（チェックボックスの裏ではない）", () => {
    render(
      <PhaseDialog
        entryId="entry-1"
        phase={null}
        onClose={() => {}}
        resolveCurrentContent={() => "{}"}
      />,
    );
    const select = screen.getByTestId(
      "phase-dialog-ai-exposure-select",
    ) as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    // 5 options: default + 4 modes
    expect(select.querySelectorAll("option").length).toBe(5);
  });

  it("AI 露出 select の初期値は 'デフォルト維持' (空文字)", () => {
    render(
      <PhaseDialog
        entryId="entry-1"
        phase={null}
        onClose={() => {}}
        resolveCurrentContent={() => "{}"}
      />,
    );
    const select = screen.getByTestId(
      "phase-dialog-ai-exposure-select",
    ) as HTMLSelectElement;
    expect(select.value).toBe("");
  });

  it("AI 露出だけ変更 → contextModeOverride のみで submit 可能", async () => {
    render(
      <PhaseDialog
        entryId="entry-1"
        phase={null}
        onClose={() => {}}
        resolveCurrentContent={() => "{}"}
      />,
    );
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

  it("新規 Phase の概要は従来どおり textarea から平文で送る", async () => {
    render(<PhaseDialog entryId="entry-1" onClose={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText(/追放後/), {
      target: { value: "新規" },
    });
    fireEvent.change(document.querySelectorAll("select")[0], {
      target: { value: "scene-1" },
    });
    fireEvent.click(screen.getAllByRole("checkbox")[0]!);
    const input = screen.getByPlaceholderText(summaryPlaceholder);
    expect(input.tagName).toBe("TEXTAREA");
    fireEvent.change(input, { target: { value: " A\n\nB " } });
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
    await waitFor(() =>
      expect(mockCreatePhase).toHaveBeenCalledWith(
        expect.objectContaining({ summaryOverride: "A\n\nB" }),
      ),
    );
  });

  it("AI 露出デフォルト + summary/content 上書きなし → submit ブロック", () => {
    render(
      <PhaseDialog
        entryId="entry-1"
        phase={null}
        onClose={() => {}}
        resolveCurrentContent={() => "{}"}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText(/追放後/), {
      target: { value: "死亡" },
    });
    const anchorSelect = document.querySelectorAll("select")[0];
    fireEvent.change(anchorSelect, { target: { value: "scene-1" } });

    const save = screen.getByRole("button", { name: /保存|Save/ });
    expect(save).toBeDisabled();
  });

  it("Detail-only Phase: existingDetailOverrideCount > 0 なら root override 無しでも保存できる", async () => {
    const phase = {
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
    };
    mockPhaseState.phasesByEntry = { "entry-1": [phase] };
    render(
      <PhaseDialog
        entryId="entry-1"
        phase={phase}
        onClose={() => {}}
        resolveCurrentContent={() => "{}"}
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
      expect(mockUpdatePhase).toHaveBeenCalledWith("phase-1", {
        label: "詳細だけ",
      });
    });
  });

  it("新規 Content は選択したアンカー時点の解決値を保存する", async () => {
    const resolveCurrentContent = vi.fn(
      (anchorNodeId: string) => `${anchorNodeId}-resolved-content`,
    );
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
        resolveCurrentContent={() => "{}"}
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
  ) => {
    const row = props.phase ?? orphan;
    mockPhaseState.phasesByEntry = { [row.entryId]: [row] };
    return render(
      <PhaseDialog
        entryId="entry-1"
        phase={orphan}
        onClose={() => {}}
        resolveCurrentContent={() => "{}"}
        {...props}
      />,
    );
  };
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
  const open = (over: Partial<typeof phase> = {}) => {
    const row = { ...phase, ...over };
    mockPhaseState.phasesByEntry = { [row.entryId]: [row] };
    return render(
      <PhaseDialog
        entryId="entry-1"
        phase={row}
        onClose={onClose}
        resolveCurrentContent={() => "seed"}
      />,
    );
  };
  const clickSave = () =>
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));
  const save = async () => {
    clickSave();
    await waitFor(() => expect(mockUpdatePhase).toHaveBeenCalledOnce());
    return mockUpdatePhase.mock.calls[0]![1] as Record<string, unknown>;
  };
  // 上書きのチェックは、概要・本文の順。
  const toggle = (index: 0 | 1) =>
    fireEvent.click(screen.getAllByRole("checkbox")[index]!);

  it.each([null, "", "合成の短い文"])(
    "継承・空・値を区別する (平文=%j)",
    (plain) => {
      open({
        summaryOverride: plain === null ? null : summaryDocFromPlain(plain),
      });
      const input = screen.queryByRole("textbox", { name: "概要" });
      if (plain === null) {
        expect(screen.getAllByRole("checkbox")[0]).not.toBeChecked();
        expect(input).not.toBeInTheDocument();
      } else {
        expect(screen.getAllByRole("checkbox")[0]).toBeChecked();
        expect(input).toHaveAttribute("aria-placeholder", summaryPlaceholder);
        expect(summaryEditor().getText()).toBe(plain);
      }
    },
  );

  it("文書と同じ概要を入力し直しても保存しない", async () => {
    open({ summaryOverride: summaryDocFromPlain("合成の短い文") });
    const editor = summaryEditor();
    act(() => {
      editor.chain().selectAll().insertContent("書きかけ").run();
    });
    act(() => {
      editor.chain().selectAll().insertContent("合成の短い文").run();
    });
    // 表示を変更せずに保存形式だけが旧平文に変わっても競合しない。
    mockPhaseState.phasesByEntry = {
      "entry-1": [{ ...phase, summaryOverride: "合成の短い文" }],
    };
    clickSave();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(mockUpdatePhase).not.toHaveBeenCalled();
  });

  it("本文と出典付き概要に触れなければ、どちらも送らない", async () => {
    open({ summaryOverride: storedDocument() });
    fireEvent.change(screen.getByDisplayValue("P"), {
      target: { value: "renamed" },
    });
    const sent = await save();
    expect(Object.keys(sent)).toEqual(["label"]);
    expect(sent).not.toHaveProperty("summaryOverride");
    expect(sent).not.toHaveProperty("contentOverride");
  });

  it("概要だけを直すと、表示の端を trim した文書を出典・途中の改行付きで送る", async () => {
    open({ summaryOverride: storedDocument() });
    const legacy = screen.queryByPlaceholderText(summaryPlaceholder);
    if (legacy) {
      // B0 の平文欄でも同じ編集を行い、保存値の差を検出する。
      fireEvent.change(legacy, { target: { value: "  AxB\nC\n\nD  " } });
    } else {
      const editor = summaryEditor();
      act(() => {
        editor.view.dispatch(editor.state.tr.insertText("x", 4));
      });
    }
    const sent = await save();
    expect(sent).not.toHaveProperty("contentOverride");
    expect(summaryPlain(sent.summaryOverride as string)).toBe("AxB\nC\n\nD");
    const doc = JSON.parse(sent.summaryOverride as string);
    expect(doc).toEqual({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "A",
              marks: [
                expect.objectContaining({
                  attrs: expect.objectContaining(marked().attrs),
                }),
              ],
            },
            { type: "text", text: "x" },
            {
              type: "text",
              text: "B",
              marks: [
                expect.objectContaining({
                  attrs: expect.objectContaining(marked().attrs),
                }),
              ],
            },
            { type: "hardBreak" },
            { type: "text", text: "C" },
          ],
        },
        { type: "paragraph" },
        { type: "paragraph", content: [{ type: "text", text: "D" }] },
      ],
    });
  });

  it.each([null, storedDocument()])(
    "チェックを元に戻すと概要を送らない (%j)",
    async (summaryOverride) => {
      open({ summaryOverride });
      toggle(0);
      toggle(0);
      clickSave();
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
      expect(mockUpdatePhase).not.toHaveBeenCalled();
    },
  );

  it("無印で同じ表示なら、保存形式だけの変更とは競合しない", async () => {
    open({ summaryOverride: "AB\n\nC" });
    act(() => {
      summaryEditor().commands.insertContent("x");
    });
    mockPhaseState.phasesByEntry = {
      "entry-1": [
        { ...phase, summaryOverride: summaryDocFromPlain("AB\n\nC") },
      ],
    };
    expect((await save()).summaryOverride).toBe(
      summaryDocFromPlain("xAB\n\nC"),
    );
  });

  it("保存直前に一覧が失われたら開いた時の写しで書かない", async () => {
    open();
    fireEvent.change(screen.getByDisplayValue("P"), {
      target: { value: "別名" },
    });
    mockPhaseState.phasesByEntry = {};
    await act(async () => {
      clickSave();
    });
    expect(mockUpdatePhase).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("有効のまま消すと空文字を送る", async () => {
    open({ summaryOverride: storedDocument() });
    const legacy = screen.queryByPlaceholderText(summaryPlaceholder);
    if (legacy) fireEvent.change(legacy, { target: { value: "" } });
    else
      act(() => {
        summaryEditor().commands.clearContent();
      });
    expect((await save()).summaryOverride).toBe("");
  });

  it("出典だけでも別窓の変更と競合したら書かない", async () => {
    open({ summaryOverride: storedDocument() });
    const legacy = screen.queryByPlaceholderText(summaryPlaceholder);
    if (legacy) fireEvent.change(legacy, { target: { value: "AxB\nC\n\nD" } });
    else
      act(() => {
        summaryEditor().commands.insertContent("x");
      });
    mockPhaseState.phasesByEntry = {
      "entry-1": [
        { ...phase, summaryOverride: storedDocument("synthetic/other") },
      ],
    };
    const error = vi.spyOn(toast, "error");
    try {
      await act(async () => {
        clickSave();
      });
      expect(error).toHaveBeenCalledWith(i18n.t("phase.editConflict"));
      expect(mockUpdatePhase).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("読めない文書は、他欄を保存しても空で上書きしない", async () => {
    open({
      summaryOverride: '{"type":"doc","content":[{"type":"unsupported"}]}',
    });
    expect(screen.getByRole("textbox", { name: "概要" })).toHaveAttribute(
      "readonly",
    );
    fireEvent.change(screen.getByDisplayValue("P"), {
      target: { value: "別名" },
    });
    expect(await save()).toEqual({ label: "別名" });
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

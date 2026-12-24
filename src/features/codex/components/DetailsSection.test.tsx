// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
  fireEvent,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DetailsSection } from "./DetailsSection";
import type { CodexEntry } from "@/features/codex/api";
import type {
  CodexDetailDefinition,
  DetailValueWithDefinition,
} from "@/features/codex/detailApi";
import { discardDetachedDrafts } from "@/hooks/detachedDrafts";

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

const makeDefinition = (
  id: string,
  name: string,
  fieldType: string,
  overrides?: Partial<CodexDetailDefinition>,
): CodexDetailDefinition => ({
  id,
  projectId: "proj-1",
  typeSlug: "character",
  name,
  fieldType,
  fieldConfig: null,
  sortOrder: 0.0,
  includeInContext: 0,
  version: 0,
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
  ...overrides,
});

const makeValueWithDef = (
  defId: string,
  name: string,
  fieldType: string,
  value: string | null,
): DetailValueWithDefinition => ({
  value: {
    id: `val-${defId}`,
    entryId: "entry-1",
    definitionId: defId,
    value,
    version: 1,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
  },
  definition: makeDefinition(defId, name, fieldType),
});

vi.mock("@/features/codex/detailApi", () => ({
  listDefinitionsByType: vi.fn(),
  listValuesByEntry: vi.fn(),
  upsertValue: vi.fn(),
  updateDefinition: vi.fn(),
}));

vi.mock("@/features/codex/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/codex/api")>();
  return { ...actual, getCodexEntry: vi.fn() };
});

const { mockUpsertOverride, mockDeleteOverride, phaseStoreState } = vi.hoisted(
  () => ({
    mockUpsertOverride: vi.fn(),
    mockDeleteOverride: vi.fn(),
    phaseStoreState: {
      phasesByEntry: {} as Record<
        string,
        Array<{ id: string; version: number }>
      >,
      detailOverrides: {} as Record<
        string,
        Array<{ phaseId: string; definitionId: string; value: string | null }>
      >,
    },
  }),
);

vi.mock("@/features/codex/phaseStore", () => ({
  clearUnverifiedPhaseList: () => undefined,
  hasUnverifiedPhaseList: () => false,
  usePhaseStore: Object.assign(
    vi.fn((sel: (s: unknown) => unknown) =>
      sel({
        detailOverrides: phaseStoreState.detailOverrides,
        upsertDetailOverride: mockUpsertOverride,
        deleteDetailOverride: mockDeleteOverride,
      }),
    ),
    {
      getState: vi.fn(() => ({
        ...phaseStoreState,
        upsertDetailOverride: mockUpsertOverride,
        deleteDetailOverride: mockDeleteOverride,
      })),
    },
  ),
}));

vi.mock("@/features/codex/components/PinEntryDialog", () => ({
  PinEntryDialog: ({
    open,
    selectionMode,
    tabs,
    onSelect,
    onClose,
  }: {
    open: boolean;
    selectionMode?: string;
    tabs?: string[];
    onSelect?: (entry: unknown) => void;
    onClose: () => void;
  }) =>
    open ? (
      <div
        data-testid="mock-pin-entry-dialog"
        data-selection-mode={selectionMode}
        data-tabs={(tabs ?? []).join(",")}
      >
        <button
          data-testid="mock-palette-pick-same"
          onClick={() =>
            onSelect?.({
              id: "ref-9",
              projectId: "proj-1",
              name: "ボブ",
              type: "character",
            })
          }
        />
        <button
          data-testid="mock-palette-pick-cross"
          onClick={() =>
            onSelect?.({
              id: "ref-x",
              projectId: "proj-OTHER",
              name: "外部",
              type: "character",
            })
          }
        />
        <button data-testid="mock-palette-close" onClick={onClose} />
      </div>
    ) : null,
}));

import {
  listDefinitionsByType,
  listValuesByEntry,
  upsertValue,
} from "@/features/codex/detailApi";
import { getCodexEntry } from "@/features/codex/api";

const mockListDefs = vi.mocked(listDefinitionsByType);
const mockListValues = vi.mocked(listValuesByEntry);
const mockUpsert = vi.mocked(upsertValue);
const mockGetEntry = vi.mocked(getCodexEntry);

describe("DetailsSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListDefs.mockResolvedValue([]);
    mockListValues.mockResolvedValue([]);
    mockUpsert.mockResolvedValue({
      id: "val-1",
      entryId: "entry-1",
      definitionId: "def-1",
      value: "test",
      version: 2,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    });
    mockGetEntry.mockResolvedValue(undefined);
    phaseStoreState.detailOverrides = {};
    phaseStoreState.phasesByEntry = {};
    mockUpsertOverride.mockImplementation(
      async (
        phaseId: string,
        definitionId: string,
        value: string | null,
        opts: { baseVersion: number; throwOnConflict?: boolean },
      ) => {
        if (!opts.throwOnConflict) return;
        phaseStoreState.phasesByEntry[mockEntry.id] = [
          { id: phaseId, version: opts.baseVersion + 1 },
        ];
        phaseStoreState.detailOverrides[phaseId] = [
          { phaseId, definitionId, value },
        ];
      },
    );
  });

  afterEach(() => {
    cleanup();
    for (const entryId of [mockEntry.id, "entry-9", "ref-9", "ref-x"]) {
      for (const definitionId of ["def-1", "def-2", "def-ref"]) {
        discardDetachedDrafts(`codex:${entryId}:detail:${definitionId}`);
        for (const phaseId of ["ph1", "ph2"]) {
          discardDetachedDrafts(
            `codex:${entryId}:override:${phaseId}:${definitionId}`,
          );
        }
      }
    }
  });

  it("shows 'No fields' message when no definitions exist", async () => {
    render(<DetailsSection entry={mockEntry} />);
    await waitFor(() => {
      expect(screen.getByTestId("details-section-empty")).toBeInTheDocument();
    });
  });

  it("renders 'Details' section header", async () => {
    render(<DetailsSection entry={mockEntry} />);
    await waitFor(() => {
      expect(screen.getByTestId("details-section-header")).toBeInTheDocument();
    });
  });

  it("renders [+ Add field] button", async () => {
    render(<DetailsSection entry={mockEntry} />);
    await waitFor(() => {
      expect(
        screen.getByTestId("details-add-field-button"),
      ).toBeInTheDocument();
    });
  });

  it("renders [⚙ Manage] button", async () => {
    render(<DetailsSection entry={mockEntry} />);
    await waitFor(() => {
      expect(screen.getByTestId("details-manage-button")).toBeInTheDocument();
    });
  });

  it("renders a text field with label", async () => {
    mockListDefs.mockResolvedValue([makeDefinition("def-1", "身長", "text")]);
    mockListValues.mockResolvedValue([]);

    render(<DetailsSection entry={mockEntry} />);
    await waitFor(() => {
      expect(screen.getByTestId("detail-field-def-1")).toBeInTheDocument();
      expect(screen.getByText("身長")).toBeInTheDocument();
    });
  });

  it("renders a dropdown field with options", async () => {
    const fieldConfig = JSON.stringify({ options: ["人間", "エルフ"] });
    mockListDefs.mockResolvedValue([
      makeDefinition("def-2", "種族", "dropdown", { fieldConfig }),
    ]);
    mockListValues.mockResolvedValue([]);

    render(<DetailsSection entry={mockEntry} />);
    await waitFor(() => {
      const select = screen.getByTestId("detail-field-dropdown-def-2");
      expect(select).toBeInTheDocument();
      expect(screen.getByText("人間")).toBeInTheDocument();
      expect(screen.getByText("エルフ")).toBeInTheDocument();
    });
  });

  it("shows current value in dropdown", async () => {
    const fieldConfig = JSON.stringify({ options: ["人間", "エルフ"] });
    mockListDefs.mockResolvedValue([
      makeDefinition("def-2", "種族", "dropdown", { fieldConfig }),
    ]);
    mockListValues.mockResolvedValue([
      makeValueWithDef("def-2", "種族", "dropdown", "エルフ"),
    ]);

    render(<DetailsSection entry={mockEntry} />);
    await waitFor(() => {
      const select = screen.getByTestId(
        "detail-field-dropdown-def-2",
      ) as HTMLSelectElement;
      expect(select.value).toBe("エルフ");
    });
  });

  it("calls upsertValue immediately when dropdown changes", async () => {
    const user = userEvent.setup();
    const fieldConfig = JSON.stringify({ options: ["人間", "エルフ"] });
    mockListDefs.mockResolvedValue([
      makeDefinition("def-2", "種族", "dropdown", { fieldConfig }),
    ]);
    mockListValues.mockResolvedValue([]);

    render(<DetailsSection entry={mockEntry} />);
    await waitFor(() => screen.getByTestId("detail-field-dropdown-def-2"));

    await user.selectOptions(
      screen.getByTestId("detail-field-dropdown-def-2"),
      "人間",
    );

    expect(mockUpsert).toHaveBeenCalledWith(
      "entry-1",
      "def-2",
      "人間",
      undefined,
    );
  });

  it("renders 🤖 icon for fields with includeInContext=1", async () => {
    mockListDefs.mockResolvedValue([
      makeDefinition("def-1", "身長", "text", { includeInContext: 1 }),
    ]);
    mockListValues.mockResolvedValue([]);

    render(<DetailsSection entry={mockEntry} />);
    await waitFor(() => {
      expect(screen.getByTestId("detail-include-context-def-1")).toHaveClass(
        "text-primary",
      );
    });
  });

  it("renders 🤖 icon inactive for fields with includeInContext=0", async () => {
    mockListDefs.mockResolvedValue([
      makeDefinition("def-1", "身長", "text", { includeInContext: 0 }),
    ]);
    mockListValues.mockResolvedValue([]);

    render(<DetailsSection entry={mockEntry} />);
    await waitFor(() => {
      expect(
        screen.getByTestId("detail-include-context-def-1"),
      ).not.toHaveClass("text-primary");
    });
  });

  it("opens ManageFieldsDialog when Manage button is clicked", async () => {
    const user = userEvent.setup();
    render(<DetailsSection entry={mockEntry} />);
    await waitFor(() => screen.getByTestId("details-manage-button"));

    await user.click(screen.getByTestId("details-manage-button"));
    expect(screen.getByTestId("manage-fields-dialog")).toBeInTheDocument();
  });

  it("renders text detail editors in compact mode", async () => {
    mockListDefs.mockResolvedValue([makeDefinition("def-1", "身長", "text")]);
    render(<DetailsSection entry={mockEntry} />);

    const field = await screen.findByTestId("detail-field-def-1");
    const editor = within(field).getByTestId("codex-content-editor");
    expect(editor.dataset.compact).toBe("true");
    expect(editor.className).not.toContain("min-h-[80px]");
  });

  describe("phase override editing", () => {
    const textDef = () => makeDefinition("def-1", "種族", "text");
    const baseValue = () => makeValueWithDef("def-1", "種族", "text", "人間");
    const PHASE = { id: "ph1", label: "第二幕", version: 1 };
    const inherited = (contextModeOverride: string | null) => {
      const source = { id: "origin", contextModeOverride };
      return new Map([["def-1", { value: "吸血鬼", source }]]);
    };

    it("shows resolved values read-only in preview mode", async () => {
      mockListDefs.mockResolvedValue([textDef()]);
      mockListValues.mockResolvedValue([baseValue()]);

      render(
        <DetailsSection
          entry={mockEntry}
          previewDetailValues={new Map([["def-1", "吸血鬼"]])}
        />,
      );

      const preview = await screen.findByTestId("detail-field-preview-def-1");
      expect(preview).toHaveTextContent("吸血鬼");
      expect(
        screen.queryByTestId("codex-content-editor"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("detail-include-context-def-1"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("details-add-field-button"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("details-manage-button"),
      ).not.toBeInTheDocument();
    });

    it("falls back to the base value in preview when no override applies", async () => {
      mockListDefs.mockResolvedValue([textDef()]);
      mockListValues.mockResolvedValue([baseValue()]);

      render(
        <DetailsSection entry={mockEntry} previewDetailValues={new Map()} />,
      );

      const preview = await screen.findByTestId("detail-field-preview-def-1");
      expect(preview).toHaveTextContent("人間");
    });

    it("creates a phase override seeded from the base value", async () => {
      const user = userEvent.setup();
      mockListDefs.mockResolvedValue([textDef()]);
      mockListValues.mockResolvedValue([baseValue()]);

      render(<DetailsSection entry={mockEntry} activePhase={PHASE} />);

      await user.click(
        await screen.findByTestId("detail-field-override-add-def-1"),
      );

      expect(mockUpsertOverride).toHaveBeenCalledWith("ph1", "def-1", "人間", {
        baseVersion: 1,
      });
    });

    it("keeps the legacy Phase writer plain when the Base seed is PM JSON", async () => {
      const user = userEvent.setup();
      const canonicalBase = JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "人間" }],
          },
        ],
      });
      mockListDefs.mockResolvedValue([textDef()]);
      mockListValues.mockResolvedValue([
        makeValueWithDef("def-1", "種族", "text", canonicalBase),
      ]);

      render(<DetailsSection entry={mockEntry} activePhase={PHASE} />);
      await user.click(
        await screen.findByTestId("detail-field-override-add-def-1"),
      );

      expect(mockUpsertOverride).toHaveBeenCalledWith("ph1", "def-1", "人間", {
        baseVersion: 1,
      });
    });

    it("shows an inherited Phase value and seeds a new override from it", async () => {
      const user = userEvent.setup();
      mockListDefs.mockResolvedValue([textDef()]);
      mockListValues.mockResolvedValue([baseValue()]);
      const activePhase = { id: "ph2", label: "第三幕", version: 3 };

      render(
        <DetailsSection
          entry={mockEntry}
          activePhase={activePhase}
          activeResolvedDetailValues={inherited(null)}
        />,
      );

      const field = await screen.findByTestId("detail-field-inherited-def-1");
      expect(field).toHaveTextContent("吸血鬼");
      expect(field).toHaveTextContent("Base: 人間");
      expect(
        screen.queryByTestId("codex-content-editor"),
      ).not.toBeInTheDocument();

      await user.click(screen.getByTestId("detail-field-override-add-def-1"));
      expect(mockUpsertOverride).toHaveBeenCalledWith(
        "ph2",
        "def-1",
        "吸血鬼",
        { baseVersion: 3 },
      );
    });

    const inheritedField = (target = PHASE) => (
      <DetailsSection
        entry={{ ...mockEntry, contextMode: "hidden" }}
        activePhase={target}
        activeResolvedDetailValues={inherited("hidden")}
      />
    );

    it.each([
      ["写す", "吸血鬼"],
      ["写さず、空から書く", ""],
      ["やめる", undefined],
    ] as const)(
      "非公開の時期の詳細を引き継ぐ前に選ぶ：%s",
      async (action, value) => {
        mockListDefs.mockResolvedValue([textDef()]);
        const view = render(inheritedField());
        fireEvent.click(
          await screen.findByTestId("detail-field-override-add-def-1"),
        );
        expect(mockUpsertOverride).not.toHaveBeenCalled();
        expect(
          screen.getByText("この内容は、AI に見せない時期に書いたものです"),
        ).toBeVisible();
        fireEvent.click(screen.getByRole("button", { name: action }));
        view.unmount();
        expect(mockUpsertOverride.mock.calls).toEqual(
          value === undefined
            ? []
            : [["ph1", "def-1", value, { baseVersion: 1 }]],
        );
      },
    );

    it("null の詳細も上書きとして扱い、消してからは再び選ぶ", async () => {
      mockListDefs.mockResolvedValue([textDef()]);
      phaseStoreState.detailOverrides = {
        ph1: [{ phaseId: "ph1", definitionId: "def-1", value: null }],
      };
      const view = render(inheritedField());
      expect(
        await screen.findByTestId("detail-field-override-input-def-1"),
      ).toHaveValue("");
      fireEvent.click(screen.getByTestId("detail-field-override-remove-def-1"));
      expect(mockDeleteOverride).toHaveBeenCalledOnce();
      phaseStoreState.detailOverrides = {};
      view.rerender(inheritedField());
      fireEvent.click(screen.getByTestId("detail-field-override-add-def-1"));
      expect(screen.getByRole("button", { name: "写す" })).toBeVisible();
      view.rerender(inheritedField({ ...PHASE, id: "ph2" }));
      expect(screen.queryByRole("button", { name: "写す" })).toBeNull();
      expect(mockUpsertOverride).not.toHaveBeenCalled();
    });

    it("edits an existing phase override instead of the base value", async () => {
      mockListDefs.mockResolvedValue([textDef()]);
      mockListValues.mockResolvedValue([baseValue()]);
      phaseStoreState.detailOverrides = {
        ph1: [{ phaseId: "ph1", definitionId: "def-1", value: "吸血鬼" }],
      };

      render(<DetailsSection entry={mockEntry} activePhase={PHASE} />);

      const input = (await screen.findByTestId(
        "detail-field-override-input-def-1",
      )) as HTMLInputElement;
      expect(input.value).toBe("吸血鬼");
      // 上書き編集中は base エディタを出さない
      expect(
        screen.queryByTestId("codex-content-editor"),
      ).not.toBeInTheDocument();

      fireEvent.change(input, { target: { value: "真祖" } });
      await act(async () => {
        fireEvent.blur(input);
      });

      expect(mockUpsertOverride).toHaveBeenCalledWith("ph1", "def-1", "真祖", {
        baseVersion: 1,
        throwOnConflict: true,
        expectedValue: "吸血鬼",
      });
      expect(mockUpsert).not.toHaveBeenCalled();
    });

    it("打っていない上書きの欄は Undo などの変更に追従し、離れても書き戻さない", async () => {
      mockListDefs.mockResolvedValue([textDef()]);
      mockListValues.mockResolvedValue([baseValue()]);
      const override = (value: string) => ({
        ph1: [{ phaseId: "ph1", definitionId: "def-1", value }],
      });
      phaseStoreState.detailOverrides = override("真祖");
      const view = render(
        <DetailsSection entry={mockEntry} activePhase={PHASE} />,
      );
      const input = (await screen.findByTestId(
        "detail-field-override-input-def-1",
      )) as HTMLInputElement;

      phaseStoreState.detailOverrides = override("吸血鬼");
      view.rerender(<DetailsSection entry={mockEntry} activePhase={PHASE} />);
      expect(input.value).toBe("吸血鬼");
      fireEvent.blur(input);
      expect(mockUpsertOverride).not.toHaveBeenCalled();

      // 打っている途中の文字は、追従で消さない。
      fireEvent.change(input, { target: { value: "打ちかけ" } });
      phaseStoreState.detailOverrides = override("別の値");
      view.rerender(<DetailsSection entry={mockEntry} activePhase={PHASE} />);
      expect(input.value).toBe("打ちかけ");
    });

    it("段階が切り替わった後に離れても、前の段階の値を切り替え先へ書かない", async () => {
      mockListDefs.mockResolvedValue([textDef()]);
      mockListValues.mockResolvedValue([baseValue()]);
      phaseStoreState.detailOverrides = {
        ph1: [{ phaseId: "ph1", definitionId: "def-1", value: "吸血鬼" }],
        ph2: [{ phaseId: "ph2", definitionId: "def-1", value: "真祖" }],
      };
      const view = render(
        <DetailsSection entry={mockEntry} activePhase={PHASE} />,
      );
      const field = () =>
        screen.findByTestId("detail-field-override-input-def-1");
      expect(await field()).toHaveValue("吸血鬼");

      view.rerender(
        <DetailsSection
          entry={mockEntry}
          activePhase={{ ...PHASE, id: "ph2" }}
        />,
      );
      const switched = await field();
      expect(switched).toHaveValue("真祖");
      fireEvent.blur(switched);
      expect(mockUpsertOverride).not.toHaveBeenCalled();
    });

    it("removes a phase override and reverts to the base editor", async () => {
      const user = userEvent.setup();
      mockListDefs.mockResolvedValue([textDef()]);
      mockListValues.mockResolvedValue([baseValue()]);
      phaseStoreState.detailOverrides = {
        ph1: [{ phaseId: "ph1", definitionId: "def-1", value: "吸血鬼" }],
      };

      render(<DetailsSection entry={mockEntry} activePhase={PHASE} />);

      await user.click(
        await screen.findByTestId("detail-field-override-remove-def-1"),
      );

      expect(mockDeleteOverride).toHaveBeenCalledWith("ph1", "def-1", {
        baseVersion: 1,
      });
    });

    it("renders a dropdown override with the field options", async () => {
      mockListDefs.mockResolvedValue([
        makeDefinition("def-2", "立場", "dropdown", {
          fieldConfig: JSON.stringify({ options: ["味方", "敵"] }),
        }),
      ]);
      mockListValues.mockResolvedValue([]);
      phaseStoreState.detailOverrides = {
        ph1: [{ phaseId: "ph1", definitionId: "def-2", value: "味方" }],
      };

      render(<DetailsSection entry={mockEntry} activePhase={PHASE} />);

      const select = (await screen.findByTestId(
        "detail-field-override-select-def-2",
      )) as HTMLSelectElement;
      expect(select.value).toBe("味方");

      await act(async () => {
        fireEvent.change(select, { target: { value: "敵" } });
      });

      expect(mockUpsertOverride).toHaveBeenCalledWith("ph1", "def-2", "敵", {
        baseVersion: 1,
        throwOnConflict: true,
        expectedValue: "味方",
      });
    });

    it("offers no override controls without an active phase", async () => {
      mockListDefs.mockResolvedValue([textDef()]);
      mockListValues.mockResolvedValue([baseValue()]);

      render(<DetailsSection entry={mockEntry} />);

      await screen.findByTestId("detail-field-def-1");
      expect(
        screen.queryByTestId("detail-field-override-add-def-1"),
      ).not.toBeInTheDocument();
    });
  });

  describe("codex_reference field", () => {
    const refDefinition = () =>
      makeDefinition("def-ref", "所有者", "codex_reference");

    it("shows the referenced entry name instead of the raw id", async () => {
      mockListDefs.mockResolvedValue([refDefinition()]);
      mockListValues.mockResolvedValue([
        makeValueWithDef("def-ref", "所有者", "codex_reference", "entry-9"),
      ]);
      mockGetEntry.mockResolvedValue({
        ...mockEntry,
        id: "entry-9",
        name: "ボブ",
      });

      render(<DetailsSection entry={mockEntry} />);

      expect(
        await screen.findByText("ボブ", {}, { timeout: 5000 }),
      ).toBeInTheDocument();
    });

    it("falls back to the raw id when the entry cannot be resolved", async () => {
      mockListDefs.mockResolvedValue([refDefinition()]);
      mockListValues.mockResolvedValue([
        makeValueWithDef("def-ref", "所有者", "codex_reference", "entry-9"),
      ]);
      mockGetEntry.mockResolvedValue(undefined);

      render(<DetailsSection entry={mockEntry} />);

      expect(await screen.findByText(/entry-9/)).toBeInTheDocument();
    });

    it("opens the Spotlight-style picker and saves the selected entry id", async () => {
      const user = userEvent.setup();
      mockListDefs.mockResolvedValue([refDefinition()]);

      render(<DetailsSection entry={mockEntry} />);
      await user.click(await screen.findByTestId("detail-field-ref-def-ref"));

      const picker = screen.getByTestId("mock-pin-entry-dialog");
      // Spotlight (PinEntryDialog) と同形式: 単一選択 + codex タブのみ
      expect(picker.getAttribute("data-selection-mode")).toBe("single");
      expect(picker.getAttribute("data-tabs")).toBe("codex");
      await user.click(screen.getByTestId("mock-palette-pick-same"));

      expect(mockUpsert).toHaveBeenCalledWith(
        "entry-1",
        "def-ref",
        "ref-9",
        undefined,
      );
      expect(
        screen.queryByTestId("mock-pin-entry-dialog"),
      ).not.toBeInTheDocument();
      // 選択直後から名前が表示される
      expect(screen.getByText("ボブ")).toBeInTheDocument();
    });

    it("ignores selections from another project", async () => {
      const user = userEvent.setup();
      mockListDefs.mockResolvedValue([refDefinition()]);

      render(<DetailsSection entry={mockEntry} />);
      await user.click(await screen.findByTestId("detail-field-ref-def-ref"));
      await user.click(screen.getByTestId("mock-palette-pick-cross"));

      expect(mockUpsert).not.toHaveBeenCalled();
    });

    it("clears the reference with the clear button", async () => {
      const user = userEvent.setup();
      mockListDefs.mockResolvedValue([refDefinition()]);
      mockListValues.mockResolvedValue([
        makeValueWithDef("def-ref", "所有者", "codex_reference", "entry-9"),
      ]);
      mockGetEntry.mockResolvedValue({
        ...mockEntry,
        id: "entry-9",
        name: "ボブ",
      });

      render(<DetailsSection entry={mockEntry} />);
      await screen.findByText("ボブ");

      await user.click(screen.getByTestId("detail-field-ref-clear-def-ref"));

      expect(mockUpsert).toHaveBeenCalledWith("entry-1", "def-ref", "", {
        baseVersion: 1,
      });
      expect(screen.queryByText("ボブ")).not.toBeInTheDocument();
    });
  });
});

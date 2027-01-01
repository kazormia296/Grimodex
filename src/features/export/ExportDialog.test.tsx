// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  act,
  render,
  renderHook,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { toast } from "sonner";
import { ExportDialog } from "./ExportDialog";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { WorkspaceViewportProvider } from "@/runtime/workspaceViewportContext";
import { discardAllAutoSaves, useAutoSave } from "@/hooks/useAutoSave";

// ---------------------------------------------------------------------------
// mocks
// ---------------------------------------------------------------------------

const { selectRows, saveTextFile } = vi.hoisted(() => ({
  selectRows: vi.fn(),
  saveTextFile: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    // 失敗の文に入れる値だけは、確かめられるように文字列へ出す
    t: (key: string, params?: { error?: string }) =>
      params?.error ? `${key}(${params.error})` : key,
  }),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

// AnimatedOverlay は motion/react + portal を含むため素通しの殻に差し替える
vi.mock("@/components/ui/animated-overlay", () => ({
  AnimatedOverlay: ({
    open,
    children,
    className,
    testId,
  }: {
    open: boolean;
    children: React.ReactNode;
    className?: string;
    testId?: string;
  }) =>
    open ? (
      <div className={className} data-testid={testId ?? "overlay"}>
        {children}
      </div>
    ) : null,
}));

const NODES = [
  {
    id: "scene-1",
    parentId: null,
    nodeType: "scene",
    sortOrder: "a0",
    title: "第一話",
  },
] as unknown as TreeNodeData[];

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (selector: (s: unknown) => unknown) =>
    selector({ nodes: NODES, expandedIds: [] }),
}));

vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => selectRows(),
      }),
    }),
  },
}));

vi.mock("@/db/schema", () => ({
  treeNodes: { id: "id", content: "content", projectId: "projectId" },
}));

vi.mock("drizzle-orm", () => ({
  eq: () => ({}),
}));

vi.mock("@/features/editor/sceneContentStore", () => ({
  useSceneContentStore: {
    getState: () => ({ liveContent: {} }),
  },
}));

const settingsData = new Map<string, string>();
const clipboardWriteText = vi.fn();
const fakeSettingsStore = {
  get: (key: string, fallback = "") => settingsData.get(key) ?? fallback,
  getBoolean: (_key: string, fallback = false) => fallback,
  getNumber: (_key: string, fallback = 0) => fallback,
  set: (key: string, value: string) => {
    settingsData.set(key, value);
  },
};
vi.mock("@/features/settings/settingsStore", () => ({
  useSettingsStore: Object.assign(
    (selector?: (s: unknown) => unknown) =>
      selector ? selector(fakeSettingsStore) : fakeSettingsStore,
    { getState: () => fakeSettingsStore },
  ),
}));

vi.mock("@/features/project/api", () => ({
  getProject: async () => null,
}));

vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "project-1",
}));

vi.mock("@/lib/exportFile", () => ({
  saveTextFile,
}));

vi.mock("./ExportSettingsPanel", () => ({
  ExportSettingsPanel: () => <div data-testid="export-settings-panel" />,
}));

vi.mock("@/features/timelapse/TimelapseExportSection", () => ({
  TimelapseExportSection: () => <div data-testid="timelapse-section" />,
}));

vi.mock("@/features/attribution/provenance", () => ({
  buildProvenanceBreakdown: async () => ({ totals: { ai: 0 }, scenes: [] }),
}));

vi.mock("@/features/attribution/provenanceAnalytics", () => ({
  loadProvenanceAnalytics: async () => null,
}));

vi.mock("@/features/attribution/exportReport", () => ({
  exportProvenanceDisclosureHtml: () => "",
  exportProvenanceDisclosureJson: () => "",
  exportProvenanceDisclosureMarkdown: () => "",
}));

vi.mock("@/features/codex/mentionNameResolver", () => ({
  currentCodexMentionResolver: () => undefined,
}));

vi.mock("@/features/vivliostyle/VivliostyleExportSection", () => ({
  VivliostyleExportSection: () => <div data-testid="vivliostyle-section" />,
}));

function sceneRow(content: string | null) {
  return { id: "scene-1", content };
}

function body(text: string) {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 保存を待っている本文の欄を 1 つ置く。 */
function pendingSceneSave(saveFn: () => Promise<void>) {
  const { result } = renderHook(() =>
    useAutoSave(saveFn, 60_000, {
      documentKey: () => ({
        kind: "tree",
        id: "scene-1",
        storage: "database",
      }),
    }),
  );
  act(() => result.current.schedule());
}

const exportButton = () =>
  screen.getByText("export.dialog.export").closest("button")!;
const copyButton = () =>
  screen.getByText("export.dialog.copy").closest("button")!;

afterEach(() => {
  discardAllAutoSaves();
});

beforeEach(() => {
  selectRows.mockReset();
  selectRows.mockImplementation(async () => [sceneRow("{}")]);
  saveTextFile.mockReset();
  saveTextFile.mockResolvedValue(null);
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  settingsData.clear();
  clipboardWriteText.mockReset();
  clipboardWriteText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: clipboardWriteText },
  });
});

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

describe("ExportDialog", () => {
  it("コピー成功後だけコピー済み表示へ切り替える", async () => {
    render(<ExportDialog open onClose={vi.fn()} />);

    fireEvent.click(screen.getByText("export.dialog.copy"));

    await waitFor(() => expect(clipboardWriteText).toHaveBeenCalledTimes(1));
    expect(screen.getByText("export.dialog.copied")).toBeInTheDocument();
  });

  it("clipboard 拒否時は失敗 toast を出し、コピー済み表示にしない", async () => {
    clipboardWriteText.mockRejectedValueOnce(new Error("denied"));
    render(<ExportDialog open onClose={vi.fn()} />);

    fireEvent.click(screen.getByText("export.dialog.copy"));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("export.dialog.clipboardFailed"),
    );
    expect(clipboardWriteText).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("export.dialog.copied")).toBeNull();
  });

  it("phone profile uses a bounded, stacked text-export layout", () => {
    render(
      <WorkspaceViewportProvider profile="phone">
        <ExportDialog open onClose={vi.fn()} />
      </WorkspaceViewportProvider>,
    );

    const dialog = screen.getByTestId("export-dialog");
    expect(dialog.className).toContain(
      "h-[var(--visual-viewport-height,100dvh)]",
    );
    expect(dialog.className).toContain("w-screen");
    expect(dialog.className).toContain("min-w-0");
    expect(dialog.className).not.toContain("min-w-[560px]");
    expect(dialog.className).toContain("pt-[env(safe-area-inset-top)]");
    expect(dialog.className).toContain("pr-[env(safe-area-inset-right)]");
    expect(dialog.className).toContain("pb-[env(safe-area-inset-bottom)]");
    expect(dialog.className).toContain("pl-[env(safe-area-inset-left)]");

    const textLayout = screen.getByTestId("export-text-layout");
    expect(textLayout).toHaveAttribute("data-layout", "stacked");
    expect(textLayout.className).toContain("flex-col");
    expect(screen.getByTestId("export-mode-tabs").className).toContain(
      "overflow-x-auto",
    );
    expect(screen.getByTestId("export-dialog-footer").className).toContain(
      "flex-wrap",
    );
  });

  it("wide profile preserves the split desktop export layout", () => {
    render(<ExportDialog open onClose={vi.fn()} />);

    expect(screen.getByTestId("export-dialog").className).toContain(
      "min-w-[560px]",
    );
    expect(screen.getByTestId("export-dialog").className).not.toContain(
      "safe-area-inset",
    );
    expect(screen.getByTestId("export-text-layout")).toHaveAttribute(
      "data-layout",
      "split",
    );
  });

  it("タブが 4 つ（テキスト/開示/動画/本の書き出し）表示される", () => {
    render(<ExportDialog open onClose={vi.fn()} />);

    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((el) => el.textContent)).toEqual([
      "timelapse.tabTextExport",
      "attribution.report",
      "timelapse.tabVideoExport",
      "vivliostyle.tab",
    ]);
  });

  it("本の書き出しタブで Vivliostyle セクションが表示され、共通フッターは出ない", () => {
    render(<ExportDialog open onClose={vi.fn()} />);

    // text モードでは共通フッターのエクスポートボタンがある
    expect(screen.getByText("export.dialog.export")).toBeInTheDocument();

    fireEvent.click(screen.getByText("vivliostyle.tab"));

    expect(screen.getByTestId("vivliostyle-section")).toBeInTheDocument();
    // 共通フッター（コピー/エクスポート）は book モードでは描画しない
    expect(screen.queryByText("export.dialog.export")).toBeNull();
    expect(screen.queryByText("export.dialog.copy")).toBeNull();
    // テキストモードの設定パネルも出ていない
    expect(screen.queryByTestId("export-settings-panel")).toBeNull();
  });

  it("modeRequest=book で開くと本の書き出しタブが選択される", () => {
    render(
      <ExportDialog
        open
        onClose={vi.fn()}
        modeRequest={{ mode: "book", seq: 1 }}
      />,
    );

    expect(screen.getByTestId("vivliostyle-section")).toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: "vivliostyle.tab" }),
    ).toHaveAttribute("aria-selected", "true");
  });

  it("タブを切り替えても text モードに戻れる", () => {
    render(
      <ExportDialog
        open
        onClose={vi.fn()}
        modeRequest={{ mode: "book", seq: 1 }}
      />,
    );

    fireEvent.click(screen.getByText("timelapse.tabTextExport"));
    expect(screen.getByTestId("export-settings-panel")).toBeInTheDocument();
    expect(screen.queryByTestId("vivliostyle-section")).toBeNull();
    expect(screen.getByText("export.dialog.export")).toBeInTheDocument();
  });

  it("ダイアログ既開時でも modeRequest の seq 変化でタブが切り替わる", () => {
    const { rerender } = render(<ExportDialog open onClose={vi.fn()} />);
    expect(screen.getByTestId("export-settings-panel")).toBeInTheDocument();

    // 開いたまま「本の書き出し」要求
    rerender(
      <ExportDialog
        open
        onClose={vi.fn()}
        modeRequest={{ mode: "book", seq: 1 }}
      />,
    );
    expect(screen.getByTestId("vivliostyle-section")).toBeInTheDocument();

    // 手動で text タブに移動した後、同じ mode の再要求（seq のみ増加）でも
    // book タブへ戻る
    fireEvent.click(screen.getByText("timelapse.tabTextExport"));
    expect(screen.queryByTestId("vivliostyle-section")).toBeNull();
    rerender(
      <ExportDialog
        open
        onClose={vi.fn()}
        modeRequest={{ mode: "book", seq: 2 }}
      />,
    );
    expect(screen.getByTestId("vivliostyle-section")).toBeInTheDocument();
  });

  it("閉じて再度開いたとき、過去の modeRequest は再適用されない（前回タブ維持）", () => {
    const { rerender } = render(
      <ExportDialog
        open
        onClose={vi.fn()}
        modeRequest={{ mode: "book", seq: 1 }}
      />,
    );
    // book タブ → 手動で text タブへ
    fireEvent.click(screen.getByText("timelapse.tabTextExport"));

    // 閉じる → タブ指定なしの経路（ツールバー等）で再度開く
    rerender(
      <ExportDialog
        open={false}
        onClose={vi.fn()}
        modeRequest={{ mode: "book", seq: 1 }}
      />,
    );
    rerender(
      <ExportDialog
        open
        onClose={vi.fn()}
        modeRequest={{ mode: "book", seq: 1 }}
      />,
    );

    // 古い要求で book に引き戻されず、前回の text タブが維持される
    expect(screen.getByTestId("export-settings-panel")).toBeInTheDocument();
    expect(screen.queryByTestId("vivliostyle-section")).toBeNull();
  });
});

describe("ExportDialog の出力する本文", () => {
  it("読込みを保留したまま書き出すと、読込みの後の本文を出力する", async () => {
    const gate = deferred<unknown[]>();
    selectRows.mockImplementation(() => gate.promise);
    render(<ExportDialog open onClose={vi.fn()} />);
    const button = exportButton();

    fireEvent.click(button);

    await waitFor(() =>
      expect(button).toHaveTextContent("common.loadingContent"),
    );
    expect(button).toBeDisabled();
    expect(copyButton()).toBeDisabled();
    expect(saveTextFile).not.toHaveBeenCalled();

    await act(async () => gate.resolve([sceneRow(body("読んだ本文"))]));

    await waitFor(() => expect(saveTextFile).toHaveBeenCalledTimes(1));
    expect(saveTextFile.mock.calls[0]?.[2]).toContain("読んだ本文");
  });

  it("開いた後に保存された本文を出力する", async () => {
    selectRows.mockImplementationOnce(async () => [sceneRow(body("前の本文"))]);
    selectRows.mockImplementation(async () => [sceneRow(body("後の本文"))]);
    render(<ExportDialog open onClose={vi.fn()} />);

    fireEvent.click(exportButton());

    await waitFor(() => expect(saveTextFile).toHaveBeenCalledTimes(1));
    expect(saveTextFile.mock.calls[0]?.[2]).toContain("後の本文");
  });

  it("読込みに失敗した時は失敗の文を出し、保存先を開かない", async () => {
    selectRows.mockRejectedValue(new Error("read failed"));
    const onClose = vi.fn();
    render(<ExportDialog open onClose={onClose} />);

    fireEvent.click(exportButton());

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "export.dialog.exportFailed(Error: read failed)",
      ),
    );
    expect(saveTextFile).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(exportButton()).toBeEnabled();
  });

  it("読んだ結果に無い場面は題名を知らせ、保存先を開かない", async () => {
    selectRows.mockImplementation(async () => []);
    render(<ExportDialog open onClose={vi.fn()} />);

    fireEvent.click(exportButton());

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "export.dialog.exportFailed(第一話)",
      ),
    );
    expect(saveTextFile).not.toHaveBeenCalled();
  });

  it.each(["", "{}", null])(
    "本文の値が %j の場面は書き出せる",
    async (content) => {
      selectRows.mockImplementation(async () => [sceneRow(content)]);
      render(<ExportDialog open onClose={vi.fn()} />);

      fireEvent.click(exportButton());

      await waitFor(() => expect(saveTextFile).toHaveBeenCalledTimes(1));
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it("コピーは読込みを待ち、読んだ本文を写してからコピー済みにする", async () => {
    const gate = deferred<unknown[]>();
    selectRows.mockImplementation(() => gate.promise);
    render(<ExportDialog open onClose={vi.fn()} />);
    const button = copyButton();

    fireEvent.click(button);

    await waitFor(() =>
      expect(button).toHaveTextContent("common.loadingContent"),
    );
    expect(button).toBeDisabled();
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(screen.queryByText("export.dialog.copied")).toBeNull();

    await act(async () => gate.resolve([sceneRow(body("読んだ本文"))]));

    await waitFor(() =>
      expect(screen.getByText("export.dialog.copied")).toBeInTheDocument(),
    );
    expect(clipboardWriteText.mock.calls[0]?.[0]).toContain("読んだ本文");
  });

  it("コピーで読込みに失敗した時は何も写さない", async () => {
    selectRows.mockRejectedValue(new Error("read failed"));
    render(<ExportDialog open onClose={vi.fn()} />);

    fireEvent.click(copyButton());

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "export.dialog.exportFailed(Error: read failed)",
      ),
    );
    expect(clipboardWriteText).not.toHaveBeenCalled();
    expect(screen.queryByText("export.dialog.copied")).toBeNull();
  });

  it("待っている本文の保存を済ませてから読んで出力する", async () => {
    let stored = body("保存前の本文");
    selectRows.mockImplementation(async () => [sceneRow(stored)]);
    const gate = deferred<void>();
    render(<ExportDialog open onClose={vi.fn()} />);
    pendingSceneSave(async () => {
      await gate.promise;
      stored = body("保存後の本文");
    });

    fireEvent.click(exportButton());
    await act(async () => {});
    // 保存が終わるまでは読み直さない（開いた時の 1 回だけ）
    expect(selectRows).toHaveBeenCalledTimes(1);

    await act(async () => gate.resolve());

    await waitFor(() => expect(saveTextFile).toHaveBeenCalledTimes(1));
    expect(saveTextFile.mock.calls[0]?.[2]).toContain("保存後の本文");
  });

  it("本文の保存に失敗した時は書き出さず、失敗の文を出す", async () => {
    render(<ExportDialog open onClose={vi.fn()} />);
    pendingSceneSave(async () => {
      throw new Error("write failed");
    });

    fireEvent.click(exportButton());

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "export.dialog.exportFailed(autoSave.failed)",
      ),
    );
    expect(saveTextFile).not.toHaveBeenCalled();
  });
});

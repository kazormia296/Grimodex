// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

const {
  mockUpdate,
  mockAddCodexLink,
  mockRemoveCodexLink,
  mockListCodexEntriesByForeshadow,
  mockListCodexEntries,
  mockGetForeshadowState,
  mockPublishAuthoritativeForeshadowRows,
  toastError,
} = vi.hoisted(() => ({
  toastError: vi.fn(),
  mockUpdate: vi.fn().mockResolvedValue(undefined),
  mockAddCodexLink: vi.fn(),
  mockRemoveCodexLink: vi.fn(),
  mockListCodexEntriesByForeshadow: vi.fn().mockResolvedValue([]),
  mockListCodexEntries: vi.fn().mockResolvedValue([]),
  mockGetForeshadowState: vi.fn(),
  mockPublishAuthoritativeForeshadowRows: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { error: toastError } }));

vi.mock("./api", () => ({
  addCodexLink: mockAddCodexLink,
  removeCodexLink: mockRemoveCodexLink,
  listCodexEntriesByForeshadow: mockListCodexEntriesByForeshadow,
}));

vi.mock("@/features/codex/api", () => ({
  listCodexMatchTargets: mockListCodexEntries,
}));

vi.mock("./foreshadowStore", () => ({
  useForeshadowStore: Object.assign(() => ({ update: mockUpdate }), {
    getState: mockGetForeshadowState,
  }),
  publishAuthoritativeForeshadowRows: mockPublishAuthoritativeForeshadowRows,
}));

vi.mock("./foreshadowNavStore", () => ({
  useForeshadowNavStore: { getState: () => ({ requestJump: vi.fn() }) },
}));

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (sel: (s: { nodes: unknown[] }) => unknown) =>
    sel({ nodes: [] }),
}));

vi.mock("@/features/layout/layoutStore", () => ({
  useLayoutStore: { getState: () => ({ showPanel: vi.fn() }) },
}));

vi.mock("@/components/ui/animated-overlay", () => ({
  AnimatedOverlay: ({
    open,
    children,
    testId,
  }: {
    open: boolean;
    children: React.ReactNode;
    testId?: string;
  }) => (open ? <div data-testid={testId ?? "overlay"}>{children}</div> : null),
}));

import { EditForeshadowDialog } from "./EditForeshadowDialog";
import type { ForeshadowWithLabel } from "./types";

function makeItem(
  overrides: Partial<ForeshadowWithLabel> = {},
): ForeshadowWithLabel {
  return {
    id: "f-1",
    projectId: "p-1",
    title: "元のタイトル",
    intent: "元の意図",
    notes: "元のメモ",
    payoffSceneId: null,
    payoffFromPos: null,
    payoffToPos: null,
    payoffConfirmed: false,
    abandoned: false,
    secret: true,
    loadBearing: null,
    version: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    label: "planned",
    setupCount: 0,
    ...overrides,
  };
}

function makeCodexEntry(id: string, name: string) {
  return {
    id,
    projectId: "p-1",
    parentId: null,
    type: "character",
    name,
    aliases: null,
    excludedAliases: null,
    summary: null,
    content: "{}",
    icon: null,
    tagsCache: null,
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

describe("EditForeshadowDialog", () => {
  beforeEach(() => {
    publishCurrentProjectId("p-1");
    setCurrentWorkspaceIdentity(null);
    toastError.mockClear();
    mockUpdate.mockClear();
    mockAddCodexLink.mockClear();
    mockRemoveCodexLink.mockClear();
    mockPublishAuthoritativeForeshadowRows.mockClear();
    mockListCodexEntriesByForeshadow.mockResolvedValue([]);
    mockListCodexEntries.mockResolvedValue([]);
    mockGetForeshadowState.mockReturnValue({ items: [makeItem()] });
    mockAddCodexLink.mockResolvedValue(makeItem({ version: 1 }));
    mockRemoveCodexLink.mockResolvedValue(makeItem({ version: 1 }));
  });

  it("open=false のとき何も表示しない", () => {
    render(
      <EditForeshadowDialog open={false} item={makeItem()} onClose={vi.fn()} />,
    );
    expect(
      screen.queryByTestId("edit-foreshadow-dialog"),
    ).not.toBeInTheDocument();
  });

  it("open=true のとき item の値を初期表示する", () => {
    const item = makeItem({
      title: "テストタイトル",
      intent: "意図",
      notes: "メモ",
    });
    render(<EditForeshadowDialog open={true} item={item} onClose={vi.fn()} />);
    expect(
      (screen.getByTestId("edit-foreshadow-title-input") as HTMLInputElement)
        .value,
    ).toBe("テストタイトル");
    expect(
      (screen.getByTestId("edit-foreshadow-intent-input") as HTMLInputElement)
        .value,
    ).toBe("意図");
    expect(
      (screen.getByTestId("edit-foreshadow-notes-input") as HTMLInputElement)
        .value,
    ).toBe("メモ");
  });

  it("変更がない場合 update を呼ばずに onClose だけ呼ぶ", async () => {
    const onClose = vi.fn();
    const item = makeItem();
    render(<EditForeshadowDialog open={true} item={item} onClose={onClose} />);
    fireEvent.click(screen.getByTestId("edit-foreshadow-save"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("タイトル変更のみ差分 patch を渡して update を呼ぶ", async () => {
    const onClose = vi.fn();
    const item = makeItem({ title: "旧タイトル" });
    render(<EditForeshadowDialog open={true} item={item} onClose={onClose} />);
    fireEvent.change(screen.getByTestId("edit-foreshadow-title-input"), {
      target: { value: "新タイトル" },
    });
    fireEvent.click(screen.getByTestId("edit-foreshadow-save"));
    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith(
        "f-1",
        expect.objectContaining({ title: "新タイトル" }),
        "p-1",
      ),
    );
    const patch = mockUpdate.mock.calls[0][1] as Record<string, unknown>;
    expect(Object.keys(patch)).toEqual(["title"]);
  });

  it("一覧に項目が無く題名が保存されないときは、更新の失敗を出して入力を残す", async () => {
    const onClose = vi.fn();
    const item = makeItem({ title: "旧タイトル" });
    mockGetForeshadowState.mockReturnValue({ items: [] });
    render(<EditForeshadowDialog open={true} item={item} onClose={onClose} />);
    fireEvent.change(screen.getByTestId("edit-foreshadow-title-input"), {
      target: { value: "新タイトル" },
    });
    fireEvent.click(screen.getByTestId("edit-foreshadow-save"));
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("伏線の更新に失敗しました"),
    );
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(
      (screen.getByTestId("edit-foreshadow-title-input") as HTMLInputElement)
        .value,
    ).toBe("新タイトル");
  });

  it("題名の保存が返ったときは閉じ、失敗の知らせは store に任せて重ねて出さない", async () => {
    const onClose = vi.fn();
    const item = makeItem({ title: "旧タイトル" });
    mockUpdate.mockResolvedValueOnce(makeItem({ version: 2 }));
    render(<EditForeshadowDialog open={true} item={item} onClose={onClose} />);
    fireEvent.change(screen.getByTestId("edit-foreshadow-title-input"), {
      target: { value: "新タイトル" },
    });
    fireEvent.click(screen.getByTestId("edit-foreshadow-save"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(toastError).not.toHaveBeenCalled();
  });

  it("保存の書込みが失敗したときは、store の知らせだけにして入力を残す", async () => {
    const onClose = vi.fn();
    const item = makeItem({ title: "旧タイトル" });
    mockUpdate.mockResolvedValueOnce(undefined);
    render(<EditForeshadowDialog open={true} item={item} onClose={onClose} />);
    fireEvent.change(screen.getByTestId("edit-foreshadow-title-input"), {
      target: { value: "新タイトル" },
    });
    fireEvent.click(screen.getByTestId("edit-foreshadow-save"));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect(toastError).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("secret チェックを表示しない", () => {
    render(
      <EditForeshadowDialog open={true} item={makeItem()} onClose={vi.fn()} />,
    );
    expect(
      screen.queryByTestId("edit-foreshadow-secret"),
    ).not.toBeInTheDocument();
  });

  it("他の欄を編集して保存しても secret を patch に含めない", async () => {
    const item = makeItem({ title: "旧タイトル", secret: false });
    render(<EditForeshadowDialog open={true} item={item} onClose={vi.fn()} />);
    fireEvent.change(screen.getByTestId("edit-foreshadow-title-input"), {
      target: { value: "新タイトル" },
    });
    fireEvent.click(screen.getByTestId("edit-foreshadow-save"));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect(mockUpdate.mock.calls[0][1]).not.toHaveProperty("secret");
  });

  it("既存の secret=true は開いて保存しても変わらない", async () => {
    const item = makeItem({ title: "旧タイトル", secret: true });
    render(<EditForeshadowDialog open={true} item={item} onClose={vi.fn()} />);
    fireEvent.change(screen.getByTestId("edit-foreshadow-title-input"), {
      target: { value: "新タイトル" },
    });
    fireEvent.click(screen.getByTestId("edit-foreshadow-save"));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect(mockUpdate.mock.calls[0][1]).not.toHaveProperty("secret");
    expect(item.secret).toBe(true);
  });

  it("abandoned チェックが差分として含まれる", async () => {
    const onClose = vi.fn();
    const item = makeItem({ abandoned: false });
    render(<EditForeshadowDialog open={true} item={item} onClose={onClose} />);
    fireEvent.click(screen.getByTestId("edit-foreshadow-abandoned"));
    fireEvent.click(screen.getByTestId("edit-foreshadow-save"));
    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith(
        "f-1",
        expect.objectContaining({ abandoned: true }),
        "p-1",
      ),
    );
  });

  it("payoff anchor がないとき payoffConfirmed チェックボックスが disabled", () => {
    const item = makeItem({ payoffSceneId: null });
    render(<EditForeshadowDialog open={true} item={item} onClose={vi.fn()} />);
    const cb = screen.getByTestId(
      "edit-foreshadow-payoff-confirmed",
    ) as HTMLInputElement;
    expect(cb.disabled).toBe(true);
  });

  it("回収先だけ残り本文の位置が無い時は、場面名と「本文に印がありません」を出す", () => {
    const item = makeItem({
      payoffSceneId: "s-1",
      payoffFromPos: null,
      payoffToPos: null,
    });
    render(<EditForeshadowDialog open={true} item={item} onClose={vi.fn()} />);
    expect(
      screen.getByTestId("edit-foreshadow-payoff-mark-missing"),
    ).toHaveTextContent("本文に印がありません");
    expect(screen.queryByText("未設定")).not.toBeInTheDocument();
  });

  it("本文の位置がある時は「本文に印がありません」を出さない", () => {
    const item = makeItem({
      payoffSceneId: "s-1",
      payoffFromPos: 0,
      payoffToPos: 5,
    });
    render(<EditForeshadowDialog open={true} item={item} onClose={vi.fn()} />);
    expect(
      screen.queryByTestId("edit-foreshadow-payoff-mark-missing"),
    ).not.toBeInTheDocument();
  });

  it("payoff anchor があるとき payoffConfirmed が操作可能", () => {
    const item = makeItem({
      payoffSceneId: "s-1",
      payoffFromPos: 0,
      payoffToPos: 5,
    });
    render(<EditForeshadowDialog open={true} item={item} onClose={vi.fn()} />);
    const cb = screen.getByTestId(
      "edit-foreshadow-payoff-confirmed",
    ) as HTMLInputElement;
    expect(cb.disabled).toBe(false);
  });

  it("キャンセルボタンで onClose が呼ばれ update は呼ばれない", async () => {
    const onClose = vi.fn();
    render(
      <EditForeshadowDialog open={true} item={makeItem()} onClose={onClose} />,
    );
    fireEvent.click(screen.getByTestId("edit-foreshadow-cancel"));
    expect(onClose).toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  describe("payoff anchor 解除フロー", () => {
    it("解除ボタン押下で確認 UI が表示される", () => {
      const item = makeItem({
        payoffSceneId: "s-1",
        payoffFromPos: 0,
        payoffToPos: 5,
      });
      render(
        <EditForeshadowDialog open={true} item={item} onClose={vi.fn()} />,
      );
      fireEvent.click(screen.getByTestId("edit-foreshadow-unset-anchor"));
      expect(
        screen.getByTestId("edit-foreshadow-unset-confirm"),
      ).toBeInTheDocument();
    });

    it("確認 UI でキャンセルすると解除状態がリセットされる", () => {
      const item = makeItem({
        payoffSceneId: "s-1",
        payoffFromPos: 0,
        payoffToPos: 5,
      });
      render(
        <EditForeshadowDialog open={true} item={item} onClose={vi.fn()} />,
      );
      fireEvent.click(screen.getByTestId("edit-foreshadow-unset-anchor"));
      fireEvent.click(screen.getByTestId("edit-foreshadow-unset-cancel"));
      expect(
        screen.queryByTestId("edit-foreshadow-unset-confirm"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId("edit-foreshadow-unset-anchor"),
      ).toBeInTheDocument();
    });

    it("確認後に保存すると patch に payoffSceneId=null が含まれる", async () => {
      const onClose = vi.fn();
      const item = makeItem({
        payoffSceneId: "s-1",
        payoffFromPos: 0,
        payoffToPos: 5,
        payoffConfirmed: true,
      });
      render(
        <EditForeshadowDialog open={true} item={item} onClose={onClose} />,
      );
      fireEvent.click(screen.getByTestId("edit-foreshadow-unset-anchor"));
      fireEvent.click(screen.getByTestId("edit-foreshadow-unset-confirm"));
      fireEvent.click(screen.getByTestId("edit-foreshadow-save"));
      await waitFor(() =>
        expect(mockUpdate).toHaveBeenCalledWith(
          "f-1",
          expect.objectContaining({
            payoffSceneId: null,
            payoffFromPos: null,
            payoffToPos: null,
            payoffConfirmed: false,
          }),
          "p-1",
        ),
      );
    });

    it("anchor 解除後 payoffConfirmed チェックボックスが disabled になる", () => {
      const item = makeItem({
        payoffSceneId: "s-1",
        payoffFromPos: 0,
        payoffToPos: 5,
      });
      render(
        <EditForeshadowDialog open={true} item={item} onClose={vi.fn()} />,
      );
      const cb = screen.getByTestId(
        "edit-foreshadow-payoff-confirmed",
      ) as HTMLInputElement;
      expect(cb.disabled).toBe(false);

      fireEvent.click(screen.getByTestId("edit-foreshadow-unset-anchor"));
      fireEvent.click(screen.getByTestId("edit-foreshadow-unset-confirm"));
      expect(cb.disabled).toBe(true);
    });
  });

  describe("Codex リンク編集", () => {
    it("保存の途中で Workspace が変わったら、紐づけを書かずに通知する", async () => {
      mockListCodexEntries.mockResolvedValue([makeCodexEntry("c-4", "人物D")]);
      mockUpdate.mockImplementationOnce(async () => {
        setCurrentWorkspaceIdentity({ path: "/other", openRevision: 2 });
        return makeItem({ version: 1 });
      });
      const onClose = vi.fn();
      render(
        <EditForeshadowDialog
          open={true}
          item={makeItem()}
          onClose={onClose}
        />,
      );
      fireEvent.click(screen.getByTestId("edit-foreshadow-add-codex"));
      fireEvent.click(
        await screen.findByTestId("edit-foreshadow-codex-option-c-4"),
      );
      fireEvent.change(screen.getByTestId("edit-foreshadow-title-input"), {
        target: { value: "改題" },
      });
      fireEvent.click(screen.getByTestId("edit-foreshadow-save"));

      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
      expect(mockAddCodexLink).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("open 時に既存リンクを表示する", async () => {
      const linked = makeCodexEntry("c-1", "人物A");
      mockListCodexEntriesByForeshadow.mockResolvedValue([linked]);
      render(
        <EditForeshadowDialog
          open={true}
          item={makeItem()}
          onClose={vi.fn()}
        />,
      );
      await waitFor(() =>
        expect(screen.getByText("人物A")).toBeInTheDocument(),
      );
    });

    it("× で既存リンクを削除マーク → Save で removeCodexLink を呼ぶ", async () => {
      const linked = makeCodexEntry("c-1", "人物A");
      mockListCodexEntriesByForeshadow.mockResolvedValue([linked]);
      const onClose = vi.fn();
      render(
        <EditForeshadowDialog
          open={true}
          item={makeItem()}
          onClose={onClose}
        />,
      );
      await waitFor(() =>
        expect(
          screen.getByTestId("edit-foreshadow-unlink-codex-c-1"),
        ).toBeInTheDocument(),
      );
      fireEvent.click(screen.getByTestId("edit-foreshadow-unlink-codex-c-1"));
      fireEvent.click(screen.getByTestId("edit-foreshadow-save"));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(mockRemoveCodexLink).toHaveBeenCalledWith("f-1", "c-1", 0, "p-1");
      expect(mockPublishAuthoritativeForeshadowRows).toHaveBeenCalledWith([
        expect.objectContaining({ id: "f-1", version: 1 }),
      ]);
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it("検索から新規追加 → Save で addCodexLink を呼ぶ", async () => {
      const entry = makeCodexEntry("c-2", "場所B");
      mockListCodexEntries.mockResolvedValue([entry]);
      const onClose = vi.fn();
      render(
        <EditForeshadowDialog
          open={true}
          item={makeItem()}
          onClose={onClose}
        />,
      );
      await waitFor(() =>
        expect(
          screen.getByTestId("edit-foreshadow-add-codex"),
        ).toBeInTheDocument(),
      );
      fireEvent.click(screen.getByTestId("edit-foreshadow-add-codex"));
      await waitFor(() =>
        expect(
          screen.getByTestId("edit-foreshadow-codex-search"),
        ).toBeInTheDocument(),
      );
      fireEvent.click(screen.getByTestId("edit-foreshadow-codex-option-c-2"));
      fireEvent.click(screen.getByTestId("edit-foreshadow-save"));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(mockAddCodexLink).toHaveBeenCalledWith("f-1", "c-2", 0, "p-1");
      expect(mockPublishAuthoritativeForeshadowRows).toHaveBeenCalledWith([
        expect.objectContaining({ id: "f-1", version: 1 }),
      ]);
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it("Cancel 時は addCodexLink / removeCodexLink を呼ばない", async () => {
      const linked = makeCodexEntry("c-1", "人物A");
      mockListCodexEntriesByForeshadow.mockResolvedValue([linked]);
      const onClose = vi.fn();
      render(
        <EditForeshadowDialog
          open={true}
          item={makeItem()}
          onClose={onClose}
        />,
      );
      await waitFor(() =>
        expect(
          screen.getByTestId("edit-foreshadow-unlink-codex-c-1"),
        ).toBeInTheDocument(),
      );
      fireEvent.click(screen.getByTestId("edit-foreshadow-unlink-codex-c-1"));
      fireEvent.click(screen.getByTestId("edit-foreshadow-cancel"));
      expect(onClose).toHaveBeenCalled();
      expect(mockAddCodexLink).not.toHaveBeenCalled();
      expect(mockRemoveCodexLink).not.toHaveBeenCalled();
    });

    it("patch 空 + Codex リンクのみ変更でも Save が完了する", async () => {
      const entry = makeCodexEntry("c-3", "アイテムC");
      mockListCodexEntries.mockResolvedValue([entry]);
      const onClose = vi.fn();
      render(
        <EditForeshadowDialog
          open={true}
          item={makeItem()}
          onClose={onClose}
        />,
      );
      await waitFor(() =>
        expect(
          screen.getByTestId("edit-foreshadow-add-codex"),
        ).toBeInTheDocument(),
      );
      fireEvent.click(screen.getByTestId("edit-foreshadow-add-codex"));
      await waitFor(() =>
        expect(
          screen.getByTestId("edit-foreshadow-codex-option-c-3"),
        ).toBeInTheDocument(),
      );
      fireEvent.click(screen.getByTestId("edit-foreshadow-codex-option-c-3"));
      fireEvent.click(screen.getByTestId("edit-foreshadow-save"));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockAddCodexLink).toHaveBeenCalledWith("f-1", "c-3", 0, "p-1");
    });
  });
});

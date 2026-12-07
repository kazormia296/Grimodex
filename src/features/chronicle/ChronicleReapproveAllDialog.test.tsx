// @vitest-environment happy-dom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTreeStore } from "@/features/tree/treeStore";
import type { RedecidableProposalItem } from "@/application/narrative-extraction/nativeApi";

const listMock = vi.hoisted(() => vi.fn());
const reapproveMock = vi.hoisted(() => vi.fn());

vi.mock("@/application/narrative-extraction/nativeApi", async (original) => ({
  ...(await original<
    typeof import("@/application/narrative-extraction/nativeApi")
  >()),
  narrativeExtractionListRedecidableProposals: listMock,
  narrativeExtractionReapproveAppliedProposals: reapproveMock,
}));

import { ChronicleReapproveAllDialog } from "./ChronicleReapproveAllDialog";

function item(
  id: string,
  overrides: Partial<RedecidableProposalItem> = {},
): RedecidableProposalItem {
  return {
    proposalId: id,
    revisionId: `${id}-r1`,
    title: `出来事 ${id}`,
    evidenceSceneIds: ["scene-1"],
    evidenceSceneIdsTruncated: false,
    rejectedAt: "2026-11-01T00:00:00.000Z",
    removedVia: "screen-delete",
    ...overrides,
  };
}

function page(items: RedecidableProposalItem[]) {
  return { items, total: items.length, nextCursor: null, limit: 50 };
}

function approvedResult(ids: string[]) {
  return {
    approved: ids.map((proposalId) => ({
      proposalId,
      revisionId: `${proposalId}-r1`,
      decisionId: `${proposalId}-d`,
    })),
    skipped: [],
    failed: [],
    stopped: false,
  };
}

function renderDialog(onApproved = vi.fn()) {
  render(
    <ChronicleReapproveAllDialog
      open
      onOpenChange={vi.fn()}
      projectId="project-1"
      onApproved={onApproved}
    />,
  );
  return onApproved;
}

const allButton = () =>
  screen.getByRole("button", { name: /^全部を承認し直す/ });

beforeEach(() => {
  listMock.mockReset();
  reapproveMock.mockReset();
  useTreeStore.setState({
    nodes: [{ id: "scene-1", title: "地下牢の朝" }] as never,
  });
});

describe("ChronicleReapproveAllDialog", () => {
  it("asks with the count and breakdown before approving every row", async () => {
    listMock
      .mockResolvedValueOnce(
        page([
          item("a"),
          item("b", { removedVia: "snapshot-restore" }),
          item("c", { removedVia: null }),
        ]),
      )
      .mockResolvedValue(page([]));
    reapproveMock.mockResolvedValue(approvedResult(["a", "b", "c"]));
    const onApproved = renderDialog();

    expect(await screen.findByText("出来事 a")).toBeTruthy();
    expect(screen.getAllByText(/地下牢の朝/)).toHaveLength(3);
    fireEvent.click(allButton());
    expect(reapproveMock).not.toHaveBeenCalled();

    const confirm = await screen.findByTestId(
      "chronicle-reapprove-all-confirm",
    );
    expect(confirm.textContent).toContain("3 件を承認し直します。");
    expect(confirm.textContent).toContain("年表での削除で外れた 1 件");
    expect(confirm.textContent).toContain(
      "スナップショットの復元で外れた 1 件",
    );
    expect(confirm.textContent).toContain("操作が分からない 1 件");
    expect(confirm.textContent).toContain("意図して外した解釈も含まれます。");
    fireEvent.click(
      within(confirm).getByRole("button", { name: "承認し直す" }),
    );

    expect(
      await screen.findByText("承認し直せる提案はありません。"),
    ).toBeTruthy();
    expect(reapproveMock).toHaveBeenCalledTimes(1);
    expect(reapproveMock.mock.calls[0]?.[0]).toEqual({
      projectId: "project-1",
      targets: ["a", "b", "c"].map((id) => ({
        proposalId: id,
        revisionId: `${id}-r1`,
      })),
    });
    expect(
      screen.getByTestId("chronicle-reapprove-all-result").textContent,
    ).toContain("3 件を承認し直しました。");
    expect(onApproved).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the confirmation is cancelled", async () => {
    listMock.mockResolvedValue(page([item("a")]));
    renderDialog();
    await screen.findByText("出来事 a");

    fireEvent.click(allButton());
    const confirm = await screen.findByTestId(
      "chronicle-reapprove-all-confirm",
    );
    fireEvent.click(
      within(confirm).getByRole("button", { name: "キャンセル" }),
    );

    await waitFor(() =>
      expect(
        screen.queryByTestId("chronicle-reapprove-all-confirm"),
      ).toBeNull(),
    );
    expect(reapproveMock).not.toHaveBeenCalled();
  });

  it("approves one row without asking and names what was skipped", async () => {
    listMock
      .mockResolvedValueOnce(page([item("a"), item("b")]))
      .mockResolvedValue(page([item("b")]));
    reapproveMock.mockResolvedValue({
      approved: [],
      skipped: [{ proposalId: "a", reasons: ["event-missing"] }],
      failed: [],
      stopped: false,
    });
    renderDialog();
    await screen.findByText("出来事 a");

    fireEvent.click(
      screen.getByRole("button", { name: "「出来事 a」を承認し直す" }),
    );

    const note = await screen.findByTestId("chronicle-reapprove-all-result");
    await waitFor(() =>
      expect(note.textContent).toContain(
        "出来事 a — 取り込んだ出来事が年表にありません",
      ),
    );
    expect(reapproveMock.mock.calls[0]?.[0].targets).toEqual([
      { proposalId: "a", revisionId: "a-r1" },
    ]);
  });

  it("shows a read failure as a failure, not as an empty list", async () => {
    listMock
      .mockRejectedValueOnce(new Error("read failed"))
      .mockResolvedValue(page([item("a")]));
    renderDialog();

    expect(
      await screen.findByText("一覧を読み込めませんでした。"),
    ).toBeTruthy();
    expect(screen.queryByText("承認し直せる提案はありません。")).toBeNull();
    expect((allButton() as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
    expect(await screen.findByText("出来事 a")).toBeTruthy();
  });

  it.each(["IPC rejection", "unexpected chunk error"])(
    "releases the write slot after %s",
    async (failure) => {
      listMock.mockResolvedValue(page([item("a")]));
      if (failure === "IPC rejection") {
        reapproveMock.mockRejectedValueOnce(new Error("boom"));
      } else {
        reapproveMock.mockResolvedValueOnce(undefined);
      }
      reapproveMock.mockResolvedValueOnce(approvedResult(["a"]));
      const onApproved = renderDialog();
      await screen.findByText("出来事 a");

      fireEvent.click(
        screen.getByRole("button", { name: "「出来事 a」を承認し直す" }),
      );

      expect(
        await screen.findByText(
          "途中でエラーになりました。残っている分は一覧に出ます。",
        ),
      ).toBeTruthy();
      expect(onApproved).toHaveBeenCalledTimes(1);
      const retry = screen.getByRole("button", {
        name: "「出来事 a」を承認し直す",
      });
      await waitFor(() => expect(retry).toBeEnabled());
      fireEvent.click(retry);
      expect(await screen.findByText("1 件を承認し直しました。")).toBeVisible();
      expect(reapproveMock).toHaveBeenCalledTimes(2);
    },
  );
});

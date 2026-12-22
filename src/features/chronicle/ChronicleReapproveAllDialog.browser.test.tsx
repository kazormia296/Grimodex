/**
 * 作品全体の一覧は、年表の「AI 抽出」の画面の上に重ねて開く。実 Chromium で、
 * 上の画面（一覧と、その確認の文）の操作が下の画面を閉じないこと、焦点が一覧に移ること、
 * Escape が一番上だけを閉じることを見る。下の画面は、抽出の画面と同じ Dialog 部品で代える。
 * 偽物は native の 2 命令だけ。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { useState } from "react";
import i18next from "i18next";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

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

const row = (id: string) => ({
  proposalId: id,
  revisionId: `${id}-r1`,
  title: `出来事 ${id}`,
  evidenceSceneIds: [],
  evidenceSceneIdsTruncated: false,
  rejectedAt: "2026-11-01T00:00:00.000Z",
  removedVia: "screen-delete" as const,
});

const onLowerOpenChange = vi.fn();

function Stacked() {
  const [listOpen, setListOpen] = useState(false);
  return (
    <>
      <Dialog open onOpenChange={onLowerOpenChange}>
        <DialogContent data-testid="lower">
          <DialogHeader>
            <DialogTitle>抽出</DialogTitle>
          </DialogHeader>
          <button
            type="button"
            data-testid="open-list"
            onClick={() => setListOpen(true)}
          >
            一覧
          </button>
        </DialogContent>
      </Dialog>
      <ChronicleReapproveAllDialog
        open={listOpen}
        onOpenChange={setListOpen}
        projectId="project-1"
      />
    </>
  );
}

const byTestId = (id: string) =>
  document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (root: HTMLElement, name: string) =>
  [...root.querySelectorAll("button")].find((el) =>
    el.textContent?.startsWith(name),
  ) as HTMLButtonElement;

beforeAll(async () => {
  await i18next.changeLanguage("ja");
});
afterEach(cleanup);

describe("ChronicleReapproveAllDialog on top of another dialog", () => {
  it("keeps the lower dialog open through list and confirmation presses", async () => {
    listMock.mockResolvedValue({
      items: [row("a"), row("b")],
      total: 2,
      nextCursor: null,
      limit: 50,
    });
    reapproveMock.mockResolvedValue({
      approved: [],
      skipped: [],
      failed: [],
      stopped: false,
    });
    render(<Stacked />);

    await userEvent.click(byTestId("open-list")!);
    await waitFor(() =>
      expect(
        document.querySelectorAll(
          '[data-testid="chronicle-reapprove-all-row"]',
        ),
      ).toHaveLength(2),
    );
    const list = byTestId("chronicle-reapprove-all")!;
    expect(list.contains(document.activeElement)).toBe(true);

    await userEvent.click(button(list, "承認し直す"));
    await waitFor(() => expect(reapproveMock).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(button(list, "全部を承認し直す").disabled).toBe(false),
    );

    await userEvent.click(button(list, "全部を承認し直す"));
    await waitFor(() =>
      expect(byTestId("chronicle-reapprove-all-confirm")).not.toBeNull(),
    );
    await userEvent.click(
      button(byTestId("chronicle-reapprove-all-confirm")!, "キャンセル"),
    );
    await waitFor(() =>
      expect(byTestId("chronicle-reapprove-all-confirm")).toBeNull(),
    );
    expect(byTestId("chronicle-reapprove-all")).not.toBeNull();

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(byTestId("chronicle-reapprove-all")).toBeNull());
    expect(byTestId("lower")).not.toBeNull();
    expect(onLowerOpenChange).not.toHaveBeenCalled();
    expect(reapproveMock).toHaveBeenCalledTimes(1);
  });
});

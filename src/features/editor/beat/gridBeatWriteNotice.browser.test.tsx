/**
 * 拒まれた Grid の書込みの文を、実 Chromium の Toaster（AppToaster）で測る。
 * 同じシーンの連続の拒否は、表示中の文を差し替える（重ねない）。
 * 別のシーンの拒否は、別の文として並ぶ。差し替えは sonner の id による。
 */
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { AppToaster } from "@/components/AppToaster";
import {
  GridBeatWriteRejected,
  type GridBeatWriteReason,
} from "./addUnplacedBeatFromGrid";
import { withGridBeatWriteNotice } from "./gridBeatWriteNotice";

const CHANGED =
  "他の窓や別の操作で Beat が変わったか見つからないため、保存しませんでした。シーンを開き直してから、もう一度お試しください。";
const PLACED = "この Beat は本文に配置されているため、ここでは変更できません。";

afterEach(() => {
  toast.dismiss();
  cleanup();
});

async function rejectWith(
  sceneId: string,
  reason: GridBeatWriteReason,
): Promise<void> {
  await withGridBeatWriteNotice(sceneId, () =>
    Promise.reject(new GridBeatWriteRejected(reason)),
  ).catch(() => undefined);
}

describe("拒まれた Grid の書込みの文（実 Toaster）", () => {
  it("同じシーンの連続の拒否は、表示中の文を差し替える（重ねない）", async () => {
    render(<AppToaster />);
    await act(() => rejectWith("s1", "changed"));
    expect(await screen.findByText(CHANGED)).toBeTruthy();

    await act(() => rejectWith("s1", "placed"));
    expect(await screen.findByText(PLACED)).toBeTruthy();
    expect(screen.queryByText(CHANGED)).toBeNull();
    expect(document.querySelectorAll("[data-sonner-toast]")).toHaveLength(1);
  });

  it("別のシーンの拒否は、別の文として並ぶ", async () => {
    render(<AppToaster />);
    await act(() => rejectWith("s1", "changed"));
    await act(() => rejectWith("s2", "placed"));
    expect(await screen.findByText(CHANGED)).toBeTruthy();
    expect(await screen.findByText(PLACED)).toBeTruthy();
    expect(document.querySelectorAll("[data-sonner-toast]")).toHaveLength(2);
  });
});

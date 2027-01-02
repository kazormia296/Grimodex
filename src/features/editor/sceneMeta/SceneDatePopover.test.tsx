// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { describe, expect, it, vi } from "vitest";
import type { TreeNodeData } from "@/features/tree/treeStore";

// 読み込んだ時点を数えるので先読みはしない。入力欄の 1 回目の読込みは混んだ機械では
// 1 秒を超えるので、待ちを 10 秒にし、試験の上限も合わせて延ばす。
vi.setConfig({ testTimeout: 60_000 });
const slow = { timeout: 10_000 };

// 入力欄（EventDateFields）は popover を開いた時に読み込む（起動時の JS から外すため）。
// factory が走る回数で「いつ読み込まれたか」を数える。
const { evaluated, updateChronicleDate } = vi.hoisted(() => ({
  evaluated: { count: 0 },
  updateChronicleDate: vi.fn(),
}));
vi.mock("@/features/chronicle/EventDateFields", async (importOriginal) => {
  evaluated.count += 1;
  return importOriginal();
});
vi.mock("@/features/chronicle/useProjectCalendar", () => ({
  useProjectCalendar: () => ({ calendar: null }),
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (
    selector: (state: {
      updateChronicleDate: typeof updateChronicleDate;
    }) => unknown,
  ) => selector({ updateChronicleDate }),
}));

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import { SceneDatePopover } from "./SceneDatePopover";

const node = {
  id: "scene-1",
  projectId: "project-1",
  chronicleStartTime: null,
  chronicleStartMinute: null,
  chronicleStartGranularity: "none",
  chronicleEndTime: null,
  chronicleEndMinute: null,
  chronicleEndGranularity: "none",
  chroniclePrecision: "exact",
} as unknown as TreeNodeData;

describe("SceneDatePopover の入力欄の読み込み", () => {
  it("開くまで読み込まず、開くと入力欄が出る。確度の 3 ボタンは最初から出ている", async () => {
    const trigger = document.createElement("button");
    document.body.append(trigger);
    const triggerRef = { current: trigger };
    const props = { onClose: vi.fn(), triggerRef, node };

    const { rerender } = render(<SceneDatePopover open={false} {...props} />);
    expect(evaluated.count).toBe(0);
    expect(screen.queryByRole("dialog")).toBeNull();

    rerender(<SceneDatePopover open {...props} />);
    // 入力欄は chunk を読み込んだ後に出る。
    expect(
      await screen.findByLabelText(/startGranularity|開始の粒度/, {}, slow),
    ).toBeTruthy();
    expect(evaluated.count).toBe(1);
    // 確度の 3 ボタンは入力欄を待たずに操作できる。
    expect(screen.getAllByRole("radio")).toHaveLength(3);
  });
});

describe("SceneDatePopover の保存の失敗", () => {
  it("日付と確度のどちらも、保存に失敗したら知らせる", async () => {
    updateChronicleDate.mockRejectedValue(new Error("disk full"));
    const trigger = document.createElement("button");
    document.body.append(trigger);
    render(
      <SceneDatePopover
        open
        onClose={vi.fn()}
        triggerRef={{ current: trigger }}
        node={node}
      />,
    );
    const failure = "保存できませんでした。もう一度お試しください。";

    fireEvent.change(
      await screen.findByLabelText(/startGranularity|開始の粒度/, {}, slow),
      { target: { value: "year" } },
    );
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(failure),
    );

    vi.mocked(toast.error).mockClear();
    fireEvent.click(screen.getAllByRole("radio")[1]);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(failure),
    );
  });
});

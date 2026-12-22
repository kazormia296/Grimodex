// @vitest-environment happy-dom
import { Component } from "react";
import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { TreeNodeData } from "@/features/tree/treeStore";

// 入力欄の chunk を読み込めない時（module の評価に失敗し、lazy の import が拒否される）。
// 入力欄だけが描かれず、同じ popover の確度の 3 ボタンは操作でき、失敗は log に残り、
// popover の上の boundary へは届かない。
const { updateChronicleDate, logged } = vi.hoisted(() => ({
  updateChronicleDate: vi.fn(),
  logged: [] as Array<{ tag: string; message: string }>,
}));
vi.mock("@/features/chronicle/EventDateFields", () => {
  throw new Error("Failed to fetch dynamically imported module");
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
vi.mock("@/lib/debugLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/debugLog")>()),
  debugLog: {
    error: (tag: string, message: string) => logged.push({ tag, message }),
  },
}));

import { SceneDatePopover } from "./SceneDatePopover";

class OuterBoundary extends Component<
  { children: ReactNode; onError: () => void },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onError();
  }
  render() {
    return this.state.failed ? <p>outer boundary</p> : this.props.children;
  }
}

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

describe("SceneDatePopover の入力欄の chunk を読み込めない時", () => {
  it("入力欄だけが消え、確度のボタンは操作でき、失敗を log に残し、上へ error を投げない", async () => {
    const trigger = document.createElement("button");
    document.body.append(trigger);
    const onOuterError = vi.fn();

    render(
      <OuterBoundary onError={onOuterError}>
        <SceneDatePopover
          open
          onClose={vi.fn()}
          triggerRef={{ current: trigger }}
          node={node}
        />
      </OuterBoundary>,
    );

    await waitFor(() =>
      expect(logged.map((entry) => entry.tag)).toContain("SceneDateFields"),
    );
    expect(onOuterError).not.toHaveBeenCalled();
    expect(screen.queryByText("outer boundary")).toBeNull();
    expect(screen.queryByLabelText(/startGranularity|開始の粒度/)).toBeNull();

    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(3);
    fireEvent.click(radios[1]!);
    expect(updateChronicleDate).toHaveBeenCalledTimes(1);
    expect(updateChronicleDate.mock.calls[0]?.[0]).toBe("scene-1");
  });
});

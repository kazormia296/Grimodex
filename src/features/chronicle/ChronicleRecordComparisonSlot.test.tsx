// @vitest-environment happy-dom
import { Suspense, lazy } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@/lib/tauri";
import { ChangeSinceBoundary } from "./ChangeSinceBoundary";
import { ChronicleRecordComparisonSlot } from "./ChronicleRecordComparisonSlot";

vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(),
  isIpcLifecycleCancellation: vi.fn(() => false),
}));

vi.mock("@/features/project/projectStore", () => ({
  useProjectStore: (
    selector: (state: { currentProjectId: string }) => string,
  ) => selector({ currentProjectId: "p1" }),
}));

const LANES = [{ id: "c1", name: "レーン一郎" }];
const LOAD_FAILED = "取り込んだ時の記録を読み込めませんでした。";

function Sibling() {
  return <p>詳細の別の欄</p>;
}

function Broken(): null {
  throw new Error("render failed");
}

afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
});

describe("詳細欄の取り込んだ時との違いの欄", () => {
  it("場面の出来事には出さず、読み取りも行わない", async () => {
    render(
      <ChronicleRecordComparisonSlot
        isScene
        eventId="e1"
        revision="r1"
        laneOptions={LANES}
      />,
    );
    await act(async () => {});
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.queryByTestId("chronicle-change-since")).toBeNull();
  });

  it("形の合わない応答は読めなかった表示だけにし、詳細欄の残りは描き続ける", async () => {
    vi.mocked(invoke).mockResolvedValue({
      title: { status: "changed", then: "旧題" },
    });
    render(
      <div>
        <Sibling />
        <ChronicleRecordComparisonSlot
          isScene={false}
          eventId="e1"
          revision="r1"
          laneOptions={LANES}
        />
      </div>,
    );
    expect((await screen.findByRole("status")).textContent).toBe(LOAD_FAILED);
    expect(screen.getByText("詳細の別の欄")).toBeTruthy();
  });

  it("描画の例外は境界で止め、詳細欄の残りは描き続ける", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      render(
        <div>
          <Sibling />
          <ChangeSinceBoundary>
            <Broken />
          </ChangeSinceBoundary>
        </div>,
      );
      expect(screen.getByText("詳細の別の欄")).toBeTruthy();
      expect(screen.queryByTestId("chronicle-change-since")).toBeNull();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("遅延の読込みに失敗しても境界で止め、詳細欄の残りは描き続ける", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const Missing = lazy(() => Promise.reject(new Error("chunk missing")));
      render(
        <div>
          <Sibling />
          <ChangeSinceBoundary>
            <Suspense fallback={null}>
              <Missing />
            </Suspense>
          </ChangeSinceBoundary>
        </div>,
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(screen.getByText("詳細の別の欄")).toBeTruthy();
    } finally {
      consoleError.mockRestore();
    }
  });
});

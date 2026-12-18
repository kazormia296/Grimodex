// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { invoke } from "@/lib/tauri";
import { ChronicleRecordComparison } from "./ChronicleRecordComparison";

vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(),
  isIpcLifecycleCancellation: () => false,
}));

vi.mock("@/features/project/projectStore", () => ({
  useProjectStore: (
    selector: (state: { currentProjectId: string }) => string,
  ) => selector({ currentProjectId: "p1" }),
}));

const LANES = [{ id: "c1", name: "レーン一郎", type: "character" }];

function titleChanged(then: string, now: string) {
  return {
    title: { status: "changed", then, now },
    date: { status: "same", value: null },
    participantIds: { status: "same", value: [] },
    sceneIds: { status: "same", value: [] },
  };
}

afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
});

describe("取り込んだ時との違いの欄", () => {
  it("取り込み記録が無い出来事には何も出さない", async () => {
    vi.mocked(invoke).mockResolvedValue(null);
    render(<ChronicleRecordComparison eventId="e1" laneOptions={LANES} />);
    await act(async () => {});
    expect(screen.queryByTestId("chronicle-change-since")).toBeNull();
  });

  it("題が変わったら、取り込んだ時と今の題を出し、日時は比べないと 1 行で示す", async () => {
    vi.mocked(invoke).mockResolvedValue(titleChanged("旧題", "新題"));
    render(<ChronicleRecordComparison eventId="e1" laneOptions={LANES} />);
    expect(await screen.findByText("取り込んだ時：旧題")).toBeTruthy();
    expect(screen.getByText("今：新題")).toBeTruthy();
    expect(screen.getByText("日時は、この画面では比べません")).toBeTruthy();
  });

  it("違いが日時だけの時は、比較欄も日時の 1 行も出さない", async () => {
    vi.mocked(invoke).mockResolvedValue({
      title: { status: "same", value: "題" },
      date: { status: "changed", then: {}, now: {} },
      participantIds: { status: "same", value: [] },
      sceneIds: { status: "same", value: [] },
    });
    render(<ChronicleRecordComparison eventId="e1" laneOptions={LANES} />);
    await act(async () => {});
    expect(screen.queryByTestId("chronicle-change-since")).toBeNull();
    expect(screen.queryByText("日時は、この画面では比べません")).toBeNull();
  });

  it("読めなかった時は、違いが無いとせず、読み込めなかったことを出す", async () => {
    vi.mocked(invoke).mockRejectedValue(new Error("unreadable"));
    render(<ChronicleRecordComparison eventId="e1" laneOptions={LANES} />);
    expect(
      await screen.findByText("取り込んだ時の記録を読み込めませんでした。"),
    ).toBeTruthy();
  });

  it("出来事を切り替えた後は、前の出来事の遅い応答を出さない", async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    vi.mocked(invoke)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(titleChanged("旧B", "新B"));
    const { rerender } = render(
      <ChronicleRecordComparison eventId="e1" laneOptions={LANES} />,
    );
    rerender(<ChronicleRecordComparison eventId="e2" laneOptions={LANES} />);
    expect(await screen.findByText("取り込んだ時：旧B")).toBeTruthy();
    await act(async () => {
      resolveFirst(titleChanged("旧A", "新A"));
    });
    expect(screen.queryByText("取り込んだ時：旧A")).toBeNull();
    expect(screen.getByText("取り込んだ時：旧B")).toBeTruthy();
  });
});

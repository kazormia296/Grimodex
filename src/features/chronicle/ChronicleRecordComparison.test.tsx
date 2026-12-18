// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import i18next from "@/lib/i18n";
import { invoke, isIpcLifecycleCancellation } from "@/lib/tauri";
import {
  ChangeSinceView,
  ChronicleRecordComparison,
} from "./ChronicleRecordComparison";
import type { ChangeRow } from "./chronicleRecordChange";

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
const SCENES = [{ id: "s1", title: "   " }];
const LOAD_FAILED = "取り込んだ時の記録を読み込めませんでした。";
const DATE_NOTE = "日時は、この画面では比べません";
const NAMES_NOTE = "参加レーンと参照シーンは、現在の名前で表示しています。";

const MIXED_ROWS: ChangeRow[] = [
  { field: "title", kind: "noName" },
  { field: "date", kind: "notCompared" },
  {
    field: "participants",
    kind: "changed",
    then: { names: ["レーン一郎"], unknown: 1 },
    now: { names: [], unknown: 2 },
  },
  { field: "scenes", kind: "notEnough" },
];

function sameRecord() {
  return {
    title: { status: "same", value: "題" },
    date: { status: "same", value: null },
    participantIds: { status: "same", value: [] },
    sceneIds: { status: "same", value: [] },
  };
}

function titleChanged(then: string, now: string) {
  return {
    ...sameRecord(),
    title: { status: "changed", then, now },
  };
}

function view(eventId: string, revision: string) {
  return (
    <ChronicleRecordComparison
      eventId={eventId}
      revision={revision}
      laneOptions={LANES}
      scenes={SCENES}
    />
  );
}

afterEach(async () => {
  cleanup();
  vi.mocked(invoke).mockReset();
  vi.mocked(isIpcLifecycleCancellation).mockReset();
  vi.mocked(isIpcLifecycleCancellation).mockReturnValue(false);
  await i18next.changeLanguage("ja");
});

describe("取り込んだ時との違いの欄", () => {
  it("取り込み記録が無い出来事には何も出さない", async () => {
    vi.mocked(invoke).mockResolvedValue(null);
    render(view("e1", "r1"));
    await act(async () => {});
    expect(screen.queryByTestId("chronicle-change-since")).toBeNull();
  });

  it("題が変わったら、取り込んだ時と今の題を出し、日時は比べないと 1 行で示す", async () => {
    vi.mocked(invoke).mockResolvedValue(titleChanged("旧題", "新題"));
    render(view("e1", "r1"));
    expect(await screen.findByText("取り込んだ時：旧題")).toBeTruthy();
    expect(screen.getByText("今：新題")).toBeTruthy();
    expect(screen.getByText(DATE_NOTE)).toBeTruthy();
  });

  it("違いが日時だけの時は、比較欄も日時の 1 行も出さない", async () => {
    vi.mocked(invoke).mockResolvedValue({
      ...sameRecord(),
      date: { status: "changed", then: {}, now: {} },
    });
    render(view("e1", "r1"));
    await act(async () => {});
    expect(screen.queryByTestId("chronicle-change-since")).toBeNull();
    expect(screen.queryByText(DATE_NOTE)).toBeNull();
  });

  it("読めなかった時は、違いが無いとせず、読み込めなかったことを role=status で出す", async () => {
    vi.mocked(invoke).mockRejectedValue(new Error("unreadable"));
    render(view("e1", "r1"));
    expect((await screen.findByRole("status")).textContent).toBe(LOAD_FAILED);
  });

  it("形の合わない応答は、読めなかった扱いにし、違いの表示を出さない", async () => {
    vi.mocked(invoke).mockResolvedValue({
      title: { status: "changed", then: "旧題" },
    });
    render(view("e1", "r1"));
    expect((await screen.findByRole("status")).textContent).toBe(LOAD_FAILED);
    expect(screen.queryByText(DATE_NOTE)).toBeNull();
  });

  it("取り消しの応答は、読めなかった表示も違いの表示も出さない", async () => {
    vi.mocked(invoke).mockRejectedValue(new Error("cancelled"));
    vi.mocked(isIpcLifecycleCancellation).mockReturnValue(true);
    render(view("e1", "r1"));
    await act(async () => {});
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByTestId("chronicle-change-since")).toBeNull();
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
    const { rerender } = render(view("e1", "r1"));
    rerender(view("e2", "r1"));
    expect(await screen.findByText("取り込んだ時：旧B")).toBeTruthy();
    await act(async () => {
      resolveFirst(titleChanged("旧A", "新A"));
    });
    expect(screen.queryByText("取り込んだ時：旧A")).toBeNull();
    expect(screen.getByText("取り込んだ時：旧B")).toBeTruthy();
  });

  it("保存で出来事の版が変わると、同じ出来事でも読み直して、今の内容を出す", async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce(titleChanged("旧題", "新題"))
      .mockResolvedValueOnce(titleChanged("旧題", "保存後の題"));
    const { rerender } = render(view("e1", "r1"));
    expect(await screen.findByText("今：新題")).toBeTruthy();
    rerender(view("e1", "r2"));
    expect(await screen.findByText("今：保存後の題")).toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("保存で題が取り込んだ時と同じになれば、違いの欄は出さない", async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce(titleChanged("旧題", "新題"))
      .mockResolvedValueOnce(sameRecord());
    const { rerender } = render(view("e1", "r1"));
    expect(await screen.findByText("今：新題")).toBeTruthy();
    rerender(view("e1", "r2"));
    await act(async () => {});
    await act(async () => {});
    expect(screen.queryByTestId("chronicle-change-since")).toBeNull();
  });

  it("版が変わらない再描画では読み直さない", async () => {
    vi.mocked(invoke).mockResolvedValue(titleChanged("旧題", "新題"));
    const { rerender } = render(view("e1", "r1"));
    await screen.findByText("今：新題");
    rerender(view("e1", "r1"));
    await act(async () => {});
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("版が変わった後の読み直し中に、前の版の遅い応答は表示しない", async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    vi.mocked(invoke)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(titleChanged("旧題", "新しい版の題"));
    const { rerender } = render(view("e1", "r1"));
    rerender(view("e1", "r2"));
    expect(await screen.findByText("今：新しい版の題")).toBeTruthy();
    await act(async () => {
      resolveFirst(titleChanged("旧題", "前の版の題"));
    });
    expect(screen.queryByText("今：前の版の題")).toBeNull();
    expect(screen.getByText("今：新しい版の題")).toBeTruthy();
  });

  it("無題の場面の名前は空の項目にせず、無題のシーンとして出す", async () => {
    vi.mocked(invoke).mockResolvedValue({
      ...sameRecord(),
      sceneIds: { status: "changed", then: ["s1"], now: [] },
    });
    render(view("e1", "r1"));
    expect(await screen.findByText("取り込んだ時：無題のシーン")).toBeTruthy();
  });

  it("空の題は、無題のイベントとして出す", async () => {
    vi.mocked(invoke).mockResolvedValue(titleChanged("", "新題"));
    render(view("e1", "r1"));
    expect(
      await screen.findByText("取り込んだ時：無題のイベント"),
    ).toBeTruthy();
  });
});

describe("違いの行の表示", () => {
  it("参加者と場面の行が無い時は、名前の注記を出さない", () => {
    render(
      <ChangeSinceView
        rows={[{ field: "title", kind: "changed", then: "旧", now: "新" }]}
      />,
    );
    expect(screen.queryByText(NAMES_NOTE)).toBeNull();
  });

  it("参加者の行があれば、名前の注記を出す", () => {
    render(
      <ChangeSinceView
        rows={[
          {
            field: "participants",
            kind: "changed",
            then: { names: ["レーン一郎"], unknown: 0 },
            now: { names: [], unknown: 0 },
          },
        ]}
      />,
    );
    expect(screen.getByText(NAMES_NOTE)).toBeTruthy();
  });

  it("当時の名前が無い題、日時の 1 行、比べられない項目、件数の行を、側のラベル付きで出す", () => {
    render(<ChangeSinceView rows={MIXED_ROWS} />);
    expect(screen.getByText("当時の名前が無い")).toBeTruthy();
    expect(screen.getByText(DATE_NOTE)).toBeTruthy();
    expect(screen.getByText("取り込んだ時：レーン一郎")).toBeTruthy();
    expect(
      screen.getByText("取り込んだ時：現在確認できない参加レーンが1件"),
    ).toBeTruthy();
    expect(
      screen.getByText("今：現在確認できない参加レーンが2件"),
    ).toBeTruthy();
    expect(
      screen.getByText("取り込んだ時の記録が足りないため、比べられません。"),
    ).toBeTruthy();
  });

  it("英語の表示でも、同じ行が英語で出る", async () => {
    await i18next.changeLanguage("en");
    render(<ChangeSinceView rows={MIXED_ROWS} />);
    expect(screen.getByText("No name from when it was added")).toBeTruthy();
    expect(
      screen.getByText("Dates and times are not compared on this screen."),
    ).toBeTruthy();
    expect(
      screen.getByText("When added: Lanes that can no longer be identified: 1"),
    ).toBeTruthy();
    expect(
      screen.getByText("Now: Lanes that can no longer be identified: 2"),
    ).toBeTruthy();
  });
});

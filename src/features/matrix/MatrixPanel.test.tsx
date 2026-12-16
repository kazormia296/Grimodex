// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import i18next from "@/lib/i18n";
import { GridBeatWriteRejected } from "@/features/editor/beat/addUnplacedBeatFromGrid";
import { MatrixPanel } from "./MatrixPanel";

type OnAddBeat = (sceneId: string, text: string) => Promise<void>;

const { mockAddUnplacedBeat, mockToastError, mockToastInfo, tableProps } =
  vi.hoisted(() => ({
    mockAddUnplacedBeat: vi.fn(),
    mockToastError: vi.fn(),
    mockToastInfo: vi.fn(),
    tableProps: { current: null as null | { onAddBeat: OnAddBeat } },
  }));

vi.mock("sonner", () => ({
  toast: { error: mockToastError, info: mockToastInfo },
}));

// 書込みの層は、実物の例外の型（GridBeatWriteRejected）を残し、追加の関数だけを差し替える。
vi.mock(
  "@/features/editor/beat/addUnplacedBeatFromGrid",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/editor/beat/addUnplacedBeatFromGrid")
    >()),
    addUnplacedBeatFromGrid: mockAddUnplacedBeat,
  }),
);

// 表は試験の対象外。受け取った onAddBeat（表からの追加の経路）を見るため、props を控えるだけにする。
vi.mock("./MatrixTable", () => ({
  MatrixTable: (props: { onAddBeat: OnAddBeat }) => {
    tableProps.current = props;
    return null;
  },
}));
vi.mock("./MatrixHeader", () => ({ MatrixHeader: () => null }));
vi.mock("./MatrixStatusBar", () => ({ MatrixStatusBar: () => null }));

// mount 時に読まれる DB 経由の一覧は、空の結果で返す（試験では IPC を呼ばない）。
vi.mock("@/features/codex/sceneCodexPinsApi", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/codex/sceneCodexPinsApi")
  >()),
  listAllSceneCodexMentionsForProject: vi.fn(async () => []),
}));
vi.mock("@/features/editor/beat/beatPovCacheApi", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/editor/beat/beatPovCacheApi")
  >()),
  listAllBeatPovForProject: vi.fn(async () => []),
}));
vi.mock("@/features/codex/tagApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/codex/tagApi")>()),
  listCodexTags: vi.fn(async () => []),
}));
vi.mock("@/features/codex/mentionRescanQueue", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/codex/mentionRescanQueue")
  >()),
  needsBodyBackfill: vi.fn(async () => false),
}));

// 下書き（問412 で承認された文言）と同じ文。
const JA_CHANGED_ELSEWHERE =
  "他の窓や別の操作で Beat が変わったか見つからないため、保存しませんでした。シーンを開き直してから、もう一度お試しください。";

describe("MatrixPanel の Beat 追加（表からの経路）", () => {
  beforeEach(async () => {
    await i18next.changeLanguage("ja");
  });

  afterEach(() => {
    cleanup();
    tableProps.current = null;
    mockAddUnplacedBeat.mockReset();
    mockToastError.mockReset();
    mockToastInfo.mockReset();
  });

  it("拒まれた追加は、その場面の拒否の文を一件だけ出し、例外は表へ戻す", async () => {
    const error = new GridBeatWriteRejected("changed");
    mockAddUnplacedBeat.mockRejectedValueOnce(error);
    render(<MatrixPanel />);
    const onAddBeat = tableProps.current?.onAddBeat;
    if (!onAddBeat) throw new Error("表に onAddBeat が渡されていない");

    await act(async () => {
      await expect(onAddBeat("scene-1", "拒まれる beat")).rejects.toBe(error);
    });

    expect(mockAddUnplacedBeat).toHaveBeenCalledWith(
      "scene-1",
      "拒まれる beat",
    );
    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenCalledWith(JA_CHANGED_ELSEWHERE, {
      id: "grid-write-rejected:scene-1",
      duration: 8000,
    });
    expect(mockToastInfo).not.toHaveBeenCalled();
  });
});

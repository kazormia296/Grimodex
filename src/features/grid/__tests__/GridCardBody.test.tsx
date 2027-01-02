// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const { mockEditUnplacedBeat, mockLoadBeatById } = vi.hoisted(() => ({
  mockEditUnplacedBeat: vi.fn(),
  mockLoadBeatById: vi.fn(),
}));
const { mockToastError, mockToastInfo } = vi.hoisted(() => ({
  mockToastError: vi.fn(),
  mockToastInfo: vi.fn(),
}));

vi.mock("@/features/editor/InlineSynopsisEditor", () => ({
  InlineSynopsisEditor: ({
    synopsis,
    placeholder,
  }: {
    synopsis: string | null;
    placeholder: string;
  }) => <div data-testid="synopsis-editor">{synopsis ?? placeholder}</div>,
}));
vi.mock("@/features/editor/beat/editUnplacedBeatFromGrid", () => ({
  editUnplacedBeatFromGrid: mockEditUnplacedBeat,
  loadBeatTextById: mockLoadBeatById,
}));
vi.mock("sonner", () => ({
  toast: { error: mockToastError, info: mockToastInfo },
}));

import { GridCardBody } from "../GridCardBody";
import { GridBeatWriteRejected } from "@/features/editor/beat/addUnplacedBeatFromGrid";
import { useGridStore } from "../gridStore";
import {
  _resetQuiescenceParticipantsForTests,
  collectQuiescenceParticipantRecovery,
  flushQuiescenceParticipants,
} from "@/application/lifecycle/quiescenceParticipants";

beforeEach(() => {
  _resetQuiescenceParticipantsForTests();
  vi.clearAllMocks();
  mockLoadBeatById.mockResolvedValue({
    id: "beat-1",
    text: "Beat A",
    // 開いた時の行（編集の before）。
    before: {
      id: "beat-1",
      beatType: "free",
      pov: null,
      collapsed: false,
      content: [{ type: "text", text: "Beat A" }],
    },
  });
  // Reset global card tab mode between tests.
  useGridStore.getState().setCardTabMode("auto");
});

afterEach(() => {
  _resetQuiescenceParticipantsForTests();
});

describe("GridCardBody", () => {
  it("両方 OFF → 空のシーン プレースホルダ", () => {
    render(
      <GridCardBody
        nodeId="n1"
        synopsis={null}
        unplacedBeatPreview={null}
        showSynopsis={false}
        showBeats={false}
      />,
    );
    expect(screen.getByText("空のシーン")).toBeDefined();
  });

  it("空のあらすじも、項目の値のまま欄に渡す", () => {
    render(
      <GridCardBody
        nodeId="n1"
        synopsis=""
        unplacedBeatPreview={null}
        showSynopsis={true}
        showBeats={false}
      />,
    );
    expect(screen.getByTestId("synopsis-editor").textContent).toBe("");
  });

  it("両タブ表示 / beats あり → デフォルトで Beat タブ選択", () => {
    const preview = JSON.stringify(["Beat A", "Beat B"]);
    render(
      <GridCardBody
        nodeId="n1"
        synopsis="my synopsis"
        unplacedBeatPreview={preview}
        showSynopsis={true}
        showBeats={true}
      />,
    );
    expect(screen.getByText("Beat A")).toBeDefined();
    expect(screen.getByText("Beat B")).toBeDefined();
    expect(screen.queryByTestId("synopsis-editor")).toBeNull();
    // Tab strip は両タブとも表示
    expect(screen.getByRole("tab", { name: /Beat/ })).toBeDefined();
    expect(screen.getByRole("tab", { name: "Synopsis" })).toBeDefined();
  });

  it("Synopsis タブをクリックすると本文が切り替わる", () => {
    const preview = JSON.stringify(["Beat A"]);
    render(
      <GridCardBody
        nodeId="n1"
        synopsis="my synopsis"
        unplacedBeatPreview={preview}
        showSynopsis={true}
        showBeats={true}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Synopsis" }));
    expect(screen.getByTestId("synopsis-editor")).toBeDefined();
    expect(screen.queryByText("Beat A")).toBeNull();
  });

  it("beats なし / synopsis あり → デフォルトで Synopsis タブ", () => {
    render(
      <GridCardBody
        nodeId="n1"
        synopsis="Stand-alone synopsis"
        unplacedBeatPreview={null}
        showSynopsis={true}
        showBeats={true}
      />,
    );
    expect(screen.getByTestId("synopsis-editor")).toBeDefined();
  });

  it("Beat タブが空のとき '＋ Beat を追加' プロンプトが出て onRequestAddBeat を呼ぶ", () => {
    const onRequestAddBeat = vi.fn();
    render(
      <GridCardBody
        nodeId="n1"
        synopsis={null}
        unplacedBeatPreview={null}
        showSynopsis={false}
        showBeats={true}
        onRequestAddBeat={onRequestAddBeat}
      />,
    );
    const prompt = screen.getByText("＋ Beat を追加");
    fireEvent.click(prompt);
    expect(onRequestAddBeat).toHaveBeenCalledTimes(1);
  });

  it("単タブのとき (showBeats のみ) はタブ strip を出さない", () => {
    const preview = JSON.stringify(["Beat A"]);
    render(
      <GridCardBody
        nodeId="n1"
        synopsis={null}
        unplacedBeatPreview={preview}
        showSynopsis={false}
        showBeats={true}
      />,
    );
    expect(screen.getByText("Beat A")).toBeDefined();
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("showBeats=false のとき Beat タブは出ず Synopsis のみ", () => {
    const preview = JSON.stringify(["Beat A"]);
    render(
      <GridCardBody
        nodeId="n1"
        synopsis="my synopsis"
        unplacedBeatPreview={preview}
        showSynopsis={true}
        showBeats={false}
      />,
    );
    expect(screen.queryByText("Beat A")).toBeNull();
    expect(screen.getByTestId("synopsis-editor")).toBeDefined();
    expect(screen.queryByRole("tab", { name: /Beat/ })).toBeNull();
  });

  it("compact=true → beat 行に line-clamp-1", () => {
    const preview = JSON.stringify(["Beat A"]);
    const { container } = render(
      <GridCardBody
        nodeId="n1"
        synopsis={null}
        unplacedBeatPreview={preview}
        showSynopsis={true}
        showBeats={true}
        compact={true}
      />,
    );
    expect(container.querySelector(".line-clamp-1")).not.toBeNull();
  });

  it("cardTabMode='synopsis' → beats があっても Synopsis タブが選択される", () => {
    useGridStore.getState().setCardTabMode("synopsis");
    const preview = JSON.stringify(["Beat A"]);
    render(
      <GridCardBody
        nodeId="n1"
        synopsis="my synopsis"
        unplacedBeatPreview={preview}
        showSynopsis={true}
        showBeats={true}
      />,
    );
    expect(screen.getByTestId("synopsis-editor")).toBeDefined();
    expect(screen.queryByText("Beat A")).toBeNull();
  });

  it("cardTabMode 非 auto のとき タブクリックは store を更新する (broadcast)", () => {
    useGridStore.getState().setCardTabMode("beat");
    const preview = JSON.stringify(["Beat A"]);
    render(
      <GridCardBody
        nodeId="n1"
        synopsis="my synopsis"
        unplacedBeatPreview={preview}
        showSynopsis={true}
        showBeats={true}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Synopsis" }));
    expect(useGridStore.getState().cardTabMode).toBe("synopsis");
  });

  it("cardTabMode='auto' のとき タブクリックは store を変更しない", () => {
    useGridStore.getState().setCardTabMode("auto");
    const preview = JSON.stringify(["Beat A"]);
    render(
      <GridCardBody
        nodeId="n1"
        synopsis="my synopsis"
        unplacedBeatPreview={preview}
        showSynopsis={true}
        showBeats={true}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Synopsis" }));
    expect(useGridStore.getState().cardTabMode).toBe("auto");
  });

  it("cardTabMode='beat' でも beats タブが非表示なら synopsis にフォールバック", () => {
    useGridStore.getState().setCardTabMode("beat");
    render(
      <GridCardBody
        nodeId="n1"
        synopsis="my synopsis"
        unplacedBeatPreview={null}
        showSynopsis={true}
        showBeats={false}
      />,
    );
    expect(screen.getByTestId("synopsis-editor")).toBeDefined();
  });

  it("Beat が複数あるときも '+ Beat' ボタンが表示され onRequestAddBeat を呼ぶ", () => {
    const onRequestAddBeat = vi.fn();
    const preview = JSON.stringify(["Beat A", "Beat B"]);
    render(
      <GridCardBody
        nodeId="n1"
        synopsis={null}
        unplacedBeatPreview={preview}
        showSynopsis={false}
        showBeats={true}
        onRequestAddBeat={onRequestAddBeat}
      />,
    );
    const addBtn = screen.getByRole("button", { name: "＋ Beat を追加" });
    fireEvent.click(addBtn);
    expect(onRequestAddBeat).toHaveBeenCalledTimes(1);
  });

  it("Beat が 4 件以上のとき先頭 3 件のみ表示 + '他 N 件' を出す", () => {
    const preview = JSON.stringify(["B1", "B2", "B3", "B4", "B5"]);
    render(
      <GridCardBody
        nodeId="n1"
        synopsis={null}
        unplacedBeatPreview={preview}
        showSynopsis={false}
        showBeats={true}
      />,
    );
    expect(screen.getByText("B1")).toBeDefined();
    expect(screen.getByText("B2")).toBeDefined();
    expect(screen.getByText("B3")).toBeDefined();
    expect(screen.queryByText("B4")).toBeNull();
    expect(screen.queryByText("B5")).toBeNull();
    expect(screen.getByText("他 2 件")).toBeDefined();
  });

  it("'他 N 件' をクリックすると全 Beat が展開され、再クリックで折りたたまれる", () => {
    const preview = JSON.stringify(["B1", "B2", "B3", "B4", "B5"]);
    render(
      <GridCardBody
        nodeId="n1"
        synopsis={null}
        unplacedBeatPreview={preview}
        showSynopsis={false}
        showBeats={true}
      />,
    );
    fireEvent.click(screen.getByText("他 2 件"));
    expect(screen.getByText("B4")).toBeDefined();
    expect(screen.getByText("B5")).toBeDefined();
    expect(screen.queryByText("他 2 件")).toBeNull();

    fireEvent.click(screen.getByText("折りたたむ"));
    expect(screen.queryByText("B4")).toBeNull();
    expect(screen.queryByText("B5")).toBeNull();
    expect(screen.getByText("他 2 件")).toBeDefined();
  });

  it("Beat が 3 件以下なら '他 N 件' は表示しない", () => {
    const preview = JSON.stringify(["B1", "B2", "B3"]);
    render(
      <GridCardBody
        nodeId="n1"
        synopsis={null}
        unplacedBeatPreview={preview}
        showSynopsis={false}
        showBeats={true}
      />,
    );
    expect(screen.queryByText(/他 \d+ 件/)).toBeNull();
  });

  it("placedBeatPreview を unplaced より前に表示する", () => {
    const placed = JSON.stringify(["Placed A", "Placed B"]);
    const unplaced = JSON.stringify(["Unplaced X"]);
    render(
      <GridCardBody
        nodeId="n1"
        synopsis={null}
        placedBeatPreview={placed}
        unplacedBeatPreview={unplaced}
        showSynopsis={false}
        showBeats={true}
      />,
    );
    expect(screen.getByText("Placed A")).toBeDefined();
    expect(screen.getByText("Placed B")).toBeDefined();
    expect(screen.getByText("Unplaced X")).toBeDefined();
    // Tab label に総数が出る (両方 ON のときのみ tablist が出るので単タブでは検証しない)
  });

  it("placed beat はダブルクリックしても編集 UI に切り替わらない", () => {
    const placed = JSON.stringify(["Placed only"]);
    render(
      <GridCardBody
        nodeId="n1"
        synopsis={null}
        placedBeatPreview={placed}
        unplacedBeatPreview={null}
        showSynopsis={false}
        showBeats={true}
      />,
    );
    const span = screen.getByText("Placed only");
    fireEvent.doubleClick(span);
    // textarea が現れない（編集モードに入らない）
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("compact=false → beat 行に line-clamp-2", () => {
    const preview = JSON.stringify(["Beat A"]);
    const { container } = render(
      <GridCardBody
        nodeId="n1"
        synopsis={null}
        unplacedBeatPreview={preview}
        showSynopsis={true}
        showBeats={true}
        compact={false}
      />,
    );
    expect(container.querySelector(".line-clamp-2")).not.toBeNull();
  });

  it.each([{ ids: undefined }, { ids: [""] }])(
    "番号が付いていない間はダブルクリックで読込も編集も始めない（$ids）",
    ({ ids }) => {
      const onEditingChange = vi.fn();
      render(
        <GridCardBody
          nodeId="n1"
          synopsis={null}
          unplacedBeatIds={ids}
          unplacedBeatPreview={'["Beat A"]'}
          showSynopsis={false}
          showBeats={true}
          onEditingChange={onEditingChange}
        />,
      );
      fireEvent.doubleClick(screen.getByText("Beat A"));
      expect(mockLoadBeatById).not.toHaveBeenCalled();
      expect(onEditingChange).not.toHaveBeenCalled();
      expect(collectQuiescenceParticipantRecovery()).toEqual([]);
    },
  );

  it("既存 Beat 編集は unmount 時にも onEditingChange を均衡させる", async () => {
    const onEditingChange = vi.fn();
    const { unmount } = render(
      <GridCardBody
        nodeId="n1"
        synopsis={null}
        unplacedBeatPreview={JSON.stringify(["Beat A"])}
        unplacedBeatIds={["beat-1"]}
        showSynopsis={false}
        showBeats={true}
        onEditingChange={onEditingChange}
      />,
    );

    fireEvent.doubleClick(screen.getByText("Beat A"));
    await waitFor(() => {
      expect(screen.getByRole("textbox")).toBeDefined();
    });
    expect(mockLoadBeatById).toHaveBeenCalledWith("n1", "beat-1");
    expect(onEditingChange).toHaveBeenLastCalledWith(true);

    unmount();

    expect(onEditingChange.mock.calls).toEqual([[true], [false]]);
    expect(mockEditUnplacedBeat).not.toHaveBeenCalled();
  });

  it("既存 Beat の hydrate 失敗を通知し、編集 pin を必ず解除する", async () => {
    const onEditingChange = vi.fn();
    mockLoadBeatById.mockRejectedValueOnce(new Error("read failed"));
    render(
      <GridCardBody
        nodeId="n1"
        unplacedBeatIds={["beat-1"]}
        synopsis={null}
        unplacedBeatPreview={JSON.stringify(["Beat A"])}
        showSynopsis={false}
        showBeats={true}
        onEditingChange={onEditingChange}
      />,
    );

    fireEvent.doubleClick(screen.getByText("Beat A"));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith(
        "Beat を読み込めませんでした",
      );
    });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(onEditingChange.mock.calls).toEqual([[true], [false]]);
    expect(mockEditUnplacedBeat).not.toHaveBeenCalled();
  });

  it("ルビを含む Beat は Grid の欄を開かず、本文の画面で直すよう知らせる", async () => {
    mockLoadBeatById.mockResolvedValueOnce({
      id: "beat-1",
      text: "Beat A",
      hasRuby: true,
    });
    const onEditingChange = vi.fn();
    render(
      <GridCardBody
        nodeId="n1"
        unplacedBeatIds={["beat-1"]}
        synopsis={null}
        unplacedBeatPreview={JSON.stringify(["Beat A"])}
        showSynopsis={false}
        showBeats={true}
        onEditingChange={onEditingChange}
      />,
    );

    fireEvent.doubleClick(screen.getByText("Beat A"));

    await waitFor(() => {
      expect(mockToastInfo).toHaveBeenCalledWith(
        "ルビを含む Beat は、本文の画面で直してください",
      );
    });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(onEditingChange.mock.calls).toEqual([[true], [false]]);
    expect(mockEditUnplacedBeat).not.toHaveBeenCalled();
  });

  it("保存失敗した既存 Beat draft をstrict retryまで保持する", async () => {
    mockEditUnplacedBeat
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValueOnce(undefined);
    render(
      <GridCardBody
        nodeId="n1"
        unplacedBeatIds={["beat-1"]}
        synopsis={null}
        unplacedBeatPreview={JSON.stringify(["Beat A"])}
        showSynopsis={false}
        showBeats={true}
      />,
    );

    fireEvent.doubleClick(screen.getByText("Beat A"));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Recoverable Beat" } });
    fireEvent.blur(input);

    await waitFor(() => expect(mockEditUnplacedBeat).toHaveBeenCalledOnce());
    expect(screen.getByRole("textbox")).toHaveValue("Recoverable Beat");
    expect(collectQuiescenceParticipantRecovery()).toEqual([
      {
        kind: "grid-beat",
        sceneId: "n1",
        beatId: "beat-1",
        text: "Recoverable Beat",
      },
    ]);

    await flushQuiescenceParticipants();
    expect(mockEditUnplacedBeat).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument(),
    );
  });

  it("拒まれた既存 Beat の編集は、その場面の拒否の文を出す（保存されなかったので error、8 秒）", async () => {
    mockEditUnplacedBeat.mockRejectedValueOnce(
      new GridBeatWriteRejected("placed"),
    );
    render(
      <GridCardBody
        nodeId="n1"
        unplacedBeatIds={["beat-1"]}
        synopsis={null}
        unplacedBeatPreview={JSON.stringify(["Beat A"])}
        showSynopsis={false}
        showBeats={true}
      />,
    );

    fireEvent.doubleClick(screen.getByText("Beat A"));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "拒まれる Beat" } });
    fireEvent.blur(input);

    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith(
        "この Beat は本文に配置されているため、ここでは変更できません。",
        { id: "grid-write-rejected:n1", duration: 8000 },
      ),
    );
    // 一回の拒否は一件の文。別の種類（info）は出さない。
    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastInfo).not.toHaveBeenCalled();
  });
});

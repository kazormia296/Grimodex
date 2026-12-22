// @vitest-environment happy-dom
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  _resetQuiescenceParticipantsForTests,
  hasPendingQuiescenceParticipantsForScopes,
} from "@/application/lifecycle/quiescenceParticipants";
import { pendingEdgeLabelEdits } from "../mapApi";
import { UserEdge } from "./UserEdge";
import { BaseEdge, getBezierPath, type EdgeProps } from "@xyflow/react";

vi.mock("@xyflow/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@xyflow/react")>();
  return {
    ...actual,
    BaseEdge: vi.fn(() => null),
    EdgeLabelRenderer: ({ children }: { children: React.ReactNode }) => (
      <>{children}</>
    ),
    getBezierPath: vi.fn(() => ["M0,0", 50, 50]),
    // Stub useInternalNode so the floating-edge code path returns valid
    // node refs without requiring a real ReactFlowProvider in tests.
    useInternalNode: (id: string) =>
      id === "missing"
        ? undefined
        : {
            measured: { width: 100, height: 50 },
            internals: { positionAbsolute: { x: 0, y: 0 } },
          },
  };
});

vi.mock("./floatingEdge", () => ({
  getFloatingEdgeParams: () => ({
    sx: 0,
    sy: 0,
    tx: 100,
    ty: 100,
    sourcePos: "right",
    targetPos: "left",
  }),
}));

function makeProps(
  overrides: Partial<EdgeProps> & { data?: Record<string, unknown> } = {},
): EdgeProps {
  return {
    id: "user:e1",
    sourceX: 0,
    sourceY: 0,
    targetX: 100,
    targetY: 100,
    sourcePosition: "right" as import("@xyflow/react").Position,
    targetPosition: "left" as import("@xyflow/react").Position,
    selected: false,
    source: "a",
    target: "b",
    data: {},
    ...overrides,
  } as EdgeProps;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => pendingEdgeLabelEdits.clear());

describe("UserEdge — 同じ節点を結ぶ曲線", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([{}, { bend: 0 }])("曲げない線は従来の path を使う %j", (data) => {
    render(<UserEdge {...makeProps({ source: "b", target: "a", data })} />);
    expect(getBezierPath).toHaveBeenCalledWith({
      sourceX: 0,
      sourceY: 0,
      sourcePosition: "right",
      targetX: 100,
      targetY: 100,
      targetPosition: "left",
    });
    expect(vi.mocked(BaseEdge).mock.calls[0][0].path).toBe("M0,0");
  });

  function expectCurve(index: number, coords: number[]) {
    const { path } = vi.mocked(BaseEdge).mock.calls[index][0];
    expect(path).toMatch(/^M[^C]+C/);
    expect(
      path
        .slice(1)
        .split(/[, C]+/)
        .map(Number),
    ).toEqual(coords.map((v) => expect.closeTo(v, 6)));
  }

  it("端点はそのまま、制御点と編集中の入力欄の中心をずらす", () => {
    const editRequest = { field: "forwardLabel" } as const;
    pendingEdgeLabelEdits.set("e1", editRequest);
    const data = { inParallelGroup: true, bend: 15 * Math.SQRT2, editRequest };
    const { container } = render(<UserEdge {...makeProps({ data })} />);
    expectCurve(0, [0, 0, 30, 20, 30, 120, 100, 100]);
    const anchor = container.querySelector<HTMLElement>(".nodrag")!;
    expect(anchor.style.transform).toMatch(/translate\(35px,\s*65px\)/);
  });

  it.each([{}, { bend: -32 }, { bend: 32 }])(
    "分けた線は選択中も空欄の要素を置かない %j",
    (curve) => {
      const data = { inParallelGroup: true, ...curve };
      const { container } = render(
        <UserEdge {...makeProps({ data, selected: true })} />,
      );
      expect(container.querySelector("div, button, input")).toBeNull();
    },
  );

  it.each(["forwardLabel", "backwardLabel"] as const)(
    "分けた線で %s だけに名前があれば、その名前だけを表示して編集できる",
    async (field) => {
      const data = { inParallelGroup: true, [field]: "名前" };
      const { container } = render(
        <UserEdge {...makeProps({ data, selected: true })} />,
      );
      expect(container.querySelectorAll(".nodrag")).toHaveLength(1);
      await userEvent.dblClick(screen.getByText("名前"));
      expect(screen.getByRole("textbox")).toHaveValue("名前");
    },
  );

  it("表裏の筋は各端点を保ち、両方を同じ向きに曲げる", () => {
    const data = {
      forwardLabel: "表",
      backwardLabel: "裏",
      bend: 15 * Math.SQRT2,
    };
    render(<UserEdge {...makeProps({ data })} />);
    const s = 6 / Math.SQRT2;
    expectCurve(0, [-s, s, 30 - s, 20 + s, 30 - s, 120 + s, 100 - s, 100 + s]);
    expectCurve(1, [100 + s, 100 - s, 30 + s, 120 - s, 30 + s, 20 - s, s, -s]);
  });
});

describe("UserEdge — ラベル編集", () => {
  beforeEach(() => {
    _resetQuiescenceParticipantsForTests();
    vi.clearAllMocks();
  });

  afterEach(() => {
    _resetQuiescenceParticipantsForTests();
  });

  it("消費後の同じ data で線を再マウントしても入力を開かない", () => {
    const editRequest = { field: "forwardLabel" } as const;
    pendingEdgeLabelEdits.set("e1", editRequest);
    const data = { inParallelGroup: true, editRequest };
    const props = makeProps({ data });
    const view = render(<UserEdge {...props} />);
    expect(screen.getByRole("textbox")).toBeVisible();
    expect(pendingEdgeLabelEdits.size).toBe(0);
    view.unmount();
    render(<UserEdge {...props} />);
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("端点がなく欄を描けないときは、端点が戻る前に指示を捨てる", () => {
    const editRequest = { field: "forwardLabel" } as const;
    pendingEdgeLabelEdits.set("e1", editRequest);
    const data = { editRequest };
    const view = render(
      <UserEdge {...makeProps({ data, source: "missing" })} />,
    );
    expect(pendingEdgeLabelEdits.size).toBe(0);
    view.rerender(<UserEdge {...makeProps({ data })} />);
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it.each([true, false])(
    "古い data は同じ向きの次の指示を消費も破棄もしない（分けた線: %s）",
    (inParallelGroup) => {
      const editRequest = { field: "backwardLabel" } as const;
      const next = { ...editRequest };
      pendingEdgeLabelEdits.set("e1", next);
      const data = { inParallelGroup, editRequest };
      render(<UserEdge {...makeProps({ data })} />);
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(pendingEdgeLabelEdits.get("e1")).toBe(next);
    },
  );

  it("ラベルなしのとき hit-area div が表示される", () => {
    const { container } = render(<UserEdge {...makeProps()} />);
    const hitArea = container.querySelector('[style*="cursor: text"]');
    expect(hitArea).toBeTruthy();
  });

  it("forwardLabel ありのとき label テキストが表示される", () => {
    render(<UserEdge {...makeProps({ data: { forwardLabel: "テスト" } })} />);
    expect(screen.getByText("テスト")).toBeTruthy();
  });

  it("forwardLabel と backwardLabel を両方表示する", () => {
    render(
      <UserEdge
        {...makeProps({
          data: { forwardLabel: "前向き", backwardLabel: "後ろ向き" },
        })}
      />,
    );
    expect(screen.getByText("前向き")).toBeTruthy();
    expect(screen.getByText("後ろ向き")).toBeTruthy();
  });

  it("ダブルクリックで forwardLabel の入力欄が表示される", async () => {
    render(<UserEdge {...makeProps({ data: { forwardLabel: "既存" } })} />);
    await userEvent.dblClick(screen.getByText("既存"));
    expect(screen.getByRole("textbox")).toBeTruthy();
  });

  it.each(["forwardLabel", "backwardLabel"] as const)(
    "%s の未確定ラベルを線と向きの scope で見つける",
    async (field) => {
      const onLabelSave = vi.fn();
      render(
        <UserEdge {...makeProps({ data: { [field]: "既存", onLabelSave } })} />,
      );
      const scope = {
        kind: "map-edge-label",
        entityId: `map-edge-label:user:e1:${field}`,
      };
      await userEvent.dblClick(screen.getByText("既存"));
      expect(hasPendingQuiescenceParticipantsForScopes([scope])).toBe(false);
      await userEvent.type(screen.getByRole("textbox"), "下書き");
      expect(hasPendingQuiescenceParticipantsForScopes([scope])).toBe(true);
      expect(
        hasPendingQuiescenceParticipantsForScopes([
          { ...scope, entityId: `map-edge-label:user:e2:${field}` },
        ]),
      ).toBe(false);
      expect(onLabelSave).not.toHaveBeenCalled();
      await userEvent.keyboard("{Escape}");
      expect(hasPendingQuiescenceParticipantsForScopes([scope])).toBe(false);
    },
  );

  it("Enter で onLabelSave が forwardLabel フィールドで呼ばれる", async () => {
    const onLabelSave = vi.fn();
    render(
      <UserEdge
        {...makeProps({ data: { forwardLabel: "既存", onLabelSave } })}
      />,
    );
    await userEvent.dblClick(screen.getByText("既存"));
    const input = screen.getByRole("textbox");
    await userEvent.clear(input);
    await userEvent.type(input, "新しい");
    await userEvent.keyboard("{Enter}");
    expect(onLabelSave).toHaveBeenCalledWith("forwardLabel", "新しい");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("空文字で確定すると null が渡される", async () => {
    const onLabelSave = vi.fn();
    render(
      <UserEdge
        {...makeProps({ data: { forwardLabel: "既存", onLabelSave } })}
      />,
    );
    await userEvent.dblClick(screen.getByText("既存"));
    const input = screen.getByRole("textbox");
    await userEvent.clear(input);
    await userEvent.keyboard("{Enter}");
    expect(onLabelSave).toHaveBeenCalledWith("forwardLabel", null);
  });

  it("Escape で onLabelSave を呼ばずに編集キャンセル", async () => {
    const onLabelSave = vi.fn();
    render(
      <UserEdge
        {...makeProps({ data: { forwardLabel: "既存", onLabelSave } })}
      />,
    );
    await userEvent.dblClick(screen.getByText("既存"));
    await userEvent.keyboard("{Escape}");
    expect(onLabelSave).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("IME composition Enter/Escape ではラベルを確定・取消ししない", async () => {
    const onLabelSave = vi.fn();
    render(
      <UserEdge
        {...makeProps({ data: { forwardLabel: "既存", onLabelSave } })}
      />,
    );
    await userEvent.dblClick(screen.getByText("既存"));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "変換中" } });

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });

    expect(onLabelSave).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toHaveValue("変換中");
    fireEvent.keyDown(input, { key: "Escape" });
  });

  it("編集中の再ダブルクリックで入力値を元ラベルへ戻さない", async () => {
    const onLabelSave = vi.fn();
    render(
      <UserEdge
        {...makeProps({ data: { forwardLabel: "既存", onLabelSave } })}
      />,
    );
    await userEvent.dblClick(screen.getByText("既存"));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "編集中" } });

    fireEvent.doubleClick(input);

    expect(screen.getByRole("textbox")).toHaveValue("編集中");
    expect(onLabelSave).not.toHaveBeenCalled();
  });

  it("保存中の追加入力を再保存し、最新値の成功まで編集を閉じない", async () => {
    const first = deferred();
    const latest = deferred();
    const onLabelSave = vi
      .fn<(field: string, label: string | null) => Promise<void>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => latest.promise);
    render(
      <UserEdge
        {...makeProps({ data: { forwardLabel: "既存", onLabelSave } })}
      />,
    );
    await userEvent.dblClick(screen.getByText("既存"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "最初" },
    });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });

    await waitFor(() => {
      expect(onLabelSave).toHaveBeenNthCalledWith(1, "forwardLabel", "最初");
    });
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "最新" },
    });

    first.resolve();
    await waitFor(() => {
      expect(onLabelSave).toHaveBeenNthCalledWith(2, "forwardLabel", "最新");
    });
    expect(screen.getByRole("textbox")).toHaveValue("最新");

    latest.resolve();
    await waitFor(() => {
      expect(screen.queryByRole("textbox")).toBeNull();
    });
  });
});

describe("UserEdge — ラベル追加プレースホルダー", () => {
  beforeEach(() => vi.clearAllMocks());

  it("選択中はラベルなしエッジに「＋ラベル」プレースホルダーが出る", () => {
    render(<UserEdge {...makeProps({ selected: true })} />);
    expect(screen.getByText("＋ラベル")).toBeTruthy();
  });

  it("非選択のラベルなしエッジにはプレースホルダーを出さない", () => {
    render(<UserEdge {...makeProps({ selected: false })} />);
    expect(screen.queryByText("＋ラベル")).toBeNull();
  });

  it("ラベルなしエッジのプレースホルダーは1つだけ", () => {
    render(<UserEdge {...makeProps({ selected: true })} />);
    expect(screen.getAllByText("＋ラベル")).toHaveLength(1);
  });

  it("ホバーでプレースホルダーが出現する", async () => {
    const { container } = render(
      <UserEdge {...makeProps({ selected: false })} />,
    );
    const hitArea = container.querySelector('[style*="cursor: text"]');
    await userEvent.hover(hitArea!.parentElement!);
    expect(screen.getByText("＋ラベル")).toBeTruthy();
  });

  it("プレースホルダーのクリックで入力欄が開く", async () => {
    render(<UserEdge {...makeProps({ selected: true })} />);
    await userEvent.click(screen.getByText("＋ラベル"));
    expect(screen.getByRole("textbox")).toBeTruthy();
  });

  it("プレースホルダーから入力した値が forwardLabel で onLabelSave に渡る", async () => {
    const onLabelSave = vi.fn();
    render(
      <UserEdge {...makeProps({ selected: true, data: { onLabelSave } })} />,
    );
    await userEvent.click(screen.getByText("＋ラベル"));
    await userEvent.type(screen.getByRole("textbox"), "入口");
    await userEvent.keyboard("{Enter}");
    expect(onLabelSave).toHaveBeenCalledWith("forwardLabel", "入口");
  });

  it("forwardLabel があるとき選択中は backward プレースホルダーが出る", () => {
    render(
      <UserEdge
        {...makeProps({ selected: true, data: { forwardLabel: "行き" } })}
      />,
    );
    expect(screen.getByText("行き")).toBeTruthy();
    expect(screen.getByText("＋ラベル")).toBeTruthy();
  });
});

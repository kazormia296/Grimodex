// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { act, render, fireEvent, waitFor } from "@testing-library/react";
import type { EventRow } from "./api";
import { invoke } from "@/lib/tauri";
import { useProjectStore } from "@/features/project/projectStore";

// 重い子コンポーネントは軽量スタブへ（key の重複検出は親側で起きるので実装不要）。
vi.mock("./ChronicleDatePicker", () => ({ ChronicleDatePicker: () => null }));
vi.mock("./ChronicleDetailField", () => ({
  ChronicleDetailField: () => <div data-testid="detail-field" />,
}));
vi.mock("./CodexEntryPicker", () => ({
  CodexEntryPicker: ({
    ariaLabel,
    onChange,
  }: {
    ariaLabel?: string;
    onChange: (id: string) => void;
  }) => (
    <div
      data-testid="codex-picker"
      aria-label={ariaLabel}
      onClick={() => onChange("c2")}
    />
  ),
}));
vi.mock("./SceneLinkField", () => ({
  SceneLinkField: () => <div data-testid="scene-link" />,
}));
// 比較欄の読み取りの回数を数える。ほかの関数は本物のまま使う。
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(async () => null),
}));
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  PopoverContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

import { ChronicleInspector, DraftTextField } from "./ChronicleInspector";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  AlreadyNotifiedSaveError,
  discardAllAutoSaves,
  flushAllAutoSaves,
} from "@/hooks/useAutoSave";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";

const NOW = "2026-06-27T00:00:00.000Z";
const draftDocumentKey = {
  kind: "chronicle-event",
  id: "draft-event",
} as const;

function ev(over: Partial<EventRow> = {}): EventRow {
  return {
    id: "ea",
    projectId: "p1",
    title: "出来事A",
    note: null,
    detail: null,
    ordinal: "a0",
    primaryCodexId: null,
    laneGroup: null,
    locationCodexId: null,
    startTime: 100,
    endTime: null,
    startMinute: null,
    endMinute: null,
    startGranularity: "day",
    endGranularity: "none",
    precision: "exact",
    kind: "generic",
    secret: false,
    revealSceneId: null,
    version: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

function renderInspector(
  over: {
    event?: EventRow;
    isScene?: boolean;
    scenes?: { id: string; title: string; hasDate?: boolean }[];
    authorRevealScenes?: { id: string; title: string }[];
    onPatch?: (patch: Partial<EventRow>) => void;
  } = {},
) {
  return render(
    <ChronicleInspector
      event={over.event ?? ev()}
      laneOptions={[]}
      locations={[]}
      scenes={over.scenes ?? []}
      authorRevealScenes={over.authorRevealScenes}
      calendar={{ daysPerYear: 360, seasonBoundaries: [] }}
      allEvents={[]}
      onPatch={over.onPatch ?? (() => {})}
      onDelete={() => {}}
      onClose={() => {}}
      isScene={over.isScene}
      onLinkScene={() => {}}
      onUnlinkScene={() => {}}
    />,
  );
}

afterEach(() => {
  useEditorSessionStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function titleInspector(event: EventRow) {
  return (
    <ChronicleInspector
      event={event}
      laneOptions={[]}
      locations={[]}
      scenes={[]}
      calendar={{ daysPerYear: 360, seasonBoundaries: [] }}
      allEvents={[]}
      onPatch={() => {}}
      onDelete={() => {}}
      onClose={() => {}}
      onLinkScene={() => {}}
      onUnlinkScene={() => {}}
    />
  );
}

function comparisonReads() {
  return vi
    .mocked(invoke)
    .mock.calls.filter(
      ([command]) => command === "chronicle_event_record_comparison",
    ).length;
}

describe("ChronicleInspector — 取り込んだ時との違いの読み直し", () => {
  it("題が保存で変わると比較欄を読み直し、変わらない再描画では読み直さない", async () => {
    const previousProjectId = useProjectStore.getState().currentProjectId;
    useProjectStore.setState({ currentProjectId: "p1" });
    vi.mocked(invoke).mockClear();
    vi.mocked(invoke).mockResolvedValue(null);
    try {
      const { rerender } = render(titleInspector(ev({ title: "旧題" })));
      await waitFor(() => expect(comparisonReads()).toBe(1));
      rerender(titleInspector(ev({ title: "新題" })));
      await waitFor(() => expect(comparisonReads()).toBe(2));
      rerender(titleInspector(ev({ title: "新題" })));
      await act(async () => {});
      expect(comparisonReads()).toBe(2);
    } finally {
      useProjectStore.setState({ currentProjectId: previousProjectId });
    }
  });
});

describe("ChronicleInspector — 開示シーン", () => {
  it.each([true, false])("secret=%s でも秘匿チェックを描かない", (secret) => {
    const { queryByRole } = renderInspector({ event: ev({ secret }) });
    expect(queryByRole("checkbox")).toBeNull();
  });

  it("secret=false の通常イベントにも表示し、選択 patch に secret を含めない", () => {
    const onPatch = vi.fn();
    const { getByLabelText } = renderInspector({
      event: ev({ secret: false }),
      scenes: [{ id: "s2", title: "第二章" }],
      onPatch,
    });

    const select = getByLabelText("開示シーン") as HTMLSelectElement;
    expect(select).toBeTruthy();
    expect([...select.options].map((option) => option.textContent)).toContain(
      "指定なし",
    );
    fireEvent.change(select, { target: { value: "s2" } });
    expect(onPatch).toHaveBeenCalledWith({ revealSceneId: "s2" });
  });

  it("候補に無いシーン（アーカイブ済みなど）を指すとき、「指定なし」に見せず、その値の option を選択して出し、解除できる", () => {
    const onPatch = vi.fn();
    const { getByLabelText } = renderInspector({
      event: ev({ revealSceneId: "gone-scene" }),
      scenes: [{ id: "s2", title: "第二章" }],
      onPatch,
    });

    const select = getByLabelText("開示シーン") as HTMLSelectElement;
    expect(select.value).toBe("gone-scene");
    expect(select.selectedOptions[0]?.textContent).toBe(
      "（見つからないシーン）",
    );
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "指定なし",
      "（見つからないシーン）",
      "第二章",
    ]);
    // 「指定なし」を選ぶと、空文字（解除）で patch する。
    fireEvent.change(select, { target: { value: "" } });
    expect(onPatch).toHaveBeenCalledWith({ revealSceneId: "" });
  });

  it.each([
    ["指定なし（null）", null],
    ["候補にあるシーン", "s2"],
  ])("%s のときは「見つからないシーン」の option を出さない", (_name, id) => {
    const { getByLabelText } = renderInspector({
      event: ev({ revealSceneId: id }),
      scenes: [{ id: "s2", title: "第二章" }],
    });
    const select = getByLabelText("開示シーン") as HTMLSelectElement;
    expect(select.value).toBe(id ?? "");
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "指定なし",
      "第二章",
    ]);
  });

  it("シーンイベントには表示せず、指定なしは空文字（解除）で patch する", () => {
    const onPatch = vi.fn();
    const { queryByLabelText, rerender, getByLabelText } = render(
      <ChronicleInspector
        event={ev({ revealSceneId: "s2" })}
        laneOptions={[]}
        locations={[]}
        scenes={[{ id: "s2", title: "第二章" }]}
        calendar={{ daysPerYear: 360, seasonBoundaries: [] }}
        onPatch={onPatch}
        onDelete={() => {}}
        onClose={() => {}}
        isScene
      />,
    );
    expect(queryByLabelText("開示シーン")).toBeNull();

    rerender(
      <ChronicleInspector
        event={ev({ revealSceneId: "s2" })}
        laneOptions={[]}
        locations={[]}
        scenes={[{ id: "s2", title: "第二章" }]}
        calendar={{ daysPerYear: 360, seasonBoundaries: [] }}
        onPatch={onPatch}
        onDelete={() => {}}
        onClose={() => {}}
      />,
    );
    fireEvent.change(getByLabelText("開示シーン"), { target: { value: "" } });
    expect(onPatch).toHaveBeenCalledWith({ revealSceneId: "" });
  });
});

describe("DraftTextField — ローカル下書き＋trailing debounce commit", () => {
  it("打鍵は即時に入力へ反映され、commit は debounce 後に最終値で 1 回だけ", async () => {
    vi.useFakeTimers();
    const onCommit = vi.fn();
    const { getByRole } = render(
      <DraftTextField
        value="初期"
        onCommit={onCommit}
        documentKey={draftDocumentKey}
      />,
    );
    const input = getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "あ" } });
    fireEvent.change(input, { target: { value: "あい" } });
    fireEvent.change(input, { target: { value: "あいう" } });
    // 打鍵中は即時反映・未 commit（per-keystroke DB 書込を出さない）。
    expect(input.value).toBe("あいう");
    expect(onCommit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("あいう");
  });

  it("commit の失敗は元の error を cause に載せた AlreadyNotifiedSaveError で再 throw する", async () => {
    const cause = Object.assign(new Error("WORKSPACE_QUARANTINED: fenced"), {
      code: "WORKSPACE_QUARANTINED",
    });
    const onCommit = vi.fn().mockRejectedValue(cause);
    const { getByRole } = render(
      <DraftTextField
        value="初期"
        onCommit={onCommit}
        documentKey={draftDocumentKey}
      />,
    );
    fireEvent.change(getByRole("textbox"), { target: { value: "編集後" } });

    const reason = await flushAllAutoSaves().catch((e: unknown) =>
      e instanceof AggregateError ? e.errors[0] : e,
    );
    expect(reason).toBeInstanceOf(AlreadyNotifiedSaveError);
    expect((reason as AlreadyNotifiedSaveError).cause).toBe(cause);
    discardAllAutoSaves();
  });

  it("blur で pending を即 flush する", async () => {
    vi.useFakeTimers();
    const onCommit = vi.fn();
    const { getByRole } = render(
      <DraftTextField
        value="初期"
        onCommit={onCommit}
        documentKey={draftDocumentKey}
      />,
    );
    const input = getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "編集後" } });
    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("編集後");
    // debounce 満了後の二重 commit なし。
    vi.advanceTimersByTime(1000);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it("unmount（選択切替の remount）でも pending を flush して編集を失わない", async () => {
    vi.useFakeTimers();
    const onCommit = vi.fn();
    const { getByRole, unmount } = render(
      <DraftTextField
        value="初期"
        onCommit={onCommit}
        documentKey={draftDocumentKey}
      />,
    );
    fireEvent.change(getByRole("textbox"), { target: { value: "途中" } });
    unmount();
    await vi.advanceTimersByTimeAsync(0);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("途中");
  });

  it("flush はスケジュール時点の commit 関数を使う（選択切替後の誤書込防止）", async () => {
    vi.useFakeTimers();
    const commitA = vi.fn();
    const commitB = vi.fn();
    const { getByRole, rerender } = render(
      <DraftTextField
        value="初期"
        onCommit={commitA}
        documentKey={draftDocumentKey}
      />,
    );
    fireEvent.change(getByRole("textbox"), { target: { value: "Aの編集" } });
    // 打鍵後に onCommit prop が差し替わっても、pending は旧 commit へ流れる。
    rerender(
      <DraftTextField
        value="初期"
        onCommit={commitB}
        documentKey={draftDocumentKey}
      />,
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(commitA).toHaveBeenCalledWith("Aの編集");
    expect(commitB).not.toHaveBeenCalled();
  });

  it("pending なしのときは外部更新（undo 等）を下書きへ取り込む", () => {
    const onCommit = vi.fn();
    const { getByRole, rerender } = render(
      <DraftTextField
        value="v1"
        onCommit={onCommit}
        documentKey={draftDocumentKey}
      />,
    );
    rerender(
      <DraftTextField
        value="v2"
        onCommit={onCommit}
        documentKey={draftDocumentKey}
      />,
    );
    expect((getByRole("textbox") as HTMLInputElement).value).toBe("v2");
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("打ち消し合って元の値へ戻った下書きは commit しない", () => {
    vi.useFakeTimers();
    const onCommit = vi.fn();
    const { getByRole } = render(
      <DraftTextField
        value="初期"
        onCommit={onCommit}
        documentKey={draftDocumentKey}
      />,
    );
    const input = getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "初期x" } });
    fireEvent.change(input, { target: { value: "初期" } });
    vi.advanceTimersByTime(500);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("multiline は textarea として描画され同じ debounce で commit する", async () => {
    vi.useFakeTimers();
    const onCommit = vi.fn();
    const { getByRole } = render(
      <DraftTextField
        value=""
        onCommit={onCommit}
        documentKey={draftDocumentKey}
        multiline
        rows={3}
      />,
    );
    const area = getByRole("textbox") as HTMLTextAreaElement;
    expect(area.tagName.toLowerCase()).toBe("textarea");
    fireEvent.change(area, { target: { value: "あらすじ" } });
    await vi.advanceTimersByTimeAsync(500);
    expect(onCommit).toHaveBeenCalledWith("あらすじ");
  });

  it("commit 失敗後も同じ下書きを blur で再試行できる", async () => {
    vi.useFakeTimers();
    const onCommit = vi
      .fn<(value: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("write failed"))
      .mockResolvedValue(undefined);
    const { getByRole } = render(
      <DraftTextField
        value="初期"
        onCommit={onCommit}
        documentKey={draftDocumentKey}
      />,
    );
    const input = getByRole("textbox") as HTMLInputElement;

    fireEvent.change(input, { target: { value: "保持する下書き" } });
    await vi.advanceTimersByTimeAsync(500);

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(
      useEditorSessionStore.getState().isDocumentDirty(draftDocumentKey),
    ).toBe(true);

    fireEvent.blur(input);
    await vi.advanceTimersByTimeAsync(0);

    expect(onCommit).toHaveBeenCalledTimes(2);
    expect(onCommit).toHaveBeenLastCalledWith("保持する下書き");
    expect(
      useEditorSessionStore.getState().isDocumentDirty(draftDocumentKey),
    ).toBe(false);
  });

  it("unmount 時の失敗下書きを quiesce が再試行して回収する", async () => {
    const onCommit = vi
      .fn<(value: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("write failed"))
      .mockResolvedValue(undefined);
    const { getByRole, unmount } = render(
      <DraftTextField
        value="初期"
        onCommit={onCommit}
        documentKey={draftDocumentKey}
      />,
    );

    fireEvent.change(getByRole("textbox"), {
      target: { value: "閉じても残る下書き" },
    });
    unmount();
    await waitFor(() => expect(onCommit).toHaveBeenCalledTimes(1));

    expect(
      useEditorSessionStore.getState().isDocumentDirty(draftDocumentKey),
    ).toBe(true);

    await flushAllAutoSaves();

    expect(onCommit).toHaveBeenCalledTimes(2);
    expect(onCommit).toHaveBeenLastCalledWith("閉じても残る下書き");
    expect(
      useEditorSessionStore.getState().isDocumentDirty(draftDocumentKey),
    ).toBe(false);
  });

  it("外部競合中は draft autosave を停止し、Keep 後だけ再開する", async () => {
    vi.useFakeTimers();
    const onCommit = vi.fn();
    const { getByRole } = render(
      <DraftTextField
        value="初期"
        onCommit={onCommit}
        documentKey={draftDocumentKey}
      />,
    );

    fireEvent.change(getByRole("textbox"), {
      target: { value: "ローカル下書き" },
    });
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: draftDocumentKey,
        sceneId: draftDocumentKey.id,
        domain: "event",
        opType: "event.update",
        entityId: draftDocumentKey.id,
      });
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(onCommit).not.toHaveBeenCalled();

    act(() => {
      useExternalWriteStore.getState().shiftConflict(draftDocumentKey);
    });
    await vi.advanceTimersByTimeAsync(500);

    expect(onCommit).toHaveBeenCalledOnce();
    expect(onCommit).toHaveBeenCalledWith("ローカル下書き");
  });

  it("Reload nonce は競合中の draft を破棄し、外部 value を採用する", async () => {
    vi.useFakeTimers();
    const onCommit = vi.fn();
    const { getByRole, rerender } = render(
      <DraftTextField
        value="初期"
        onCommit={onCommit}
        documentKey={draftDocumentKey}
      />,
    );

    fireEvent.change(getByRole("textbox"), {
      target: { value: "破棄する下書き" },
    });
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: draftDocumentKey,
        sceneId: draftDocumentKey.id,
        domain: "event",
        opType: "event.update",
        entityId: draftDocumentKey.id,
      });
      useExternalWriteStore.getState().bumpReloadNonce(draftDocumentKey);
    });
    rerender(
      <DraftTextField
        value="外部の値"
        onCommit={onCommit}
        documentKey={draftDocumentKey}
      />,
    );
    await vi.advanceTimersByTimeAsync(1000);

    expect(onCommit).not.toHaveBeenCalled();
    expect((getByRole("textbox") as HTMLInputElement).value).toBe("外部の値");
    expect(
      useEditorSessionStore.getState().isDocumentDirty(draftDocumentKey),
    ).toBe(false);
  });
});

describe("ChronicleInspector — 子要素の React key", () => {
  it("詳細欄と参照シーン節が同一 key で重複せず、React の重複 key 警告を出さない", () => {
    const errors: string[] = [];
    const spy = vi
      .spyOn(console, "error")
      .mockImplementation((...args: unknown[]) => {
        errors.push(args.map((a) => String(a)).join(" "));
      });

    const { getAllByTestId } = renderInspector();

    spy.mockRestore();
    const dupKeyWarnings = errors.filter((e) =>
      /Encountered two children with the same key|same key/i.test(e),
    );
    expect(dupKeyWarnings).toEqual([]);
    // 詳細欄・参照シーン節はそれぞれ 1 つだけ（増殖しない）。
    expect(getAllByTestId("detail-field").length).toBe(1);
    expect(getAllByTestId("scene-link").length).toBe(1);
  });
});

describe("ChronicleInspector — Workspace Glass", () => {
  it("外枠は透過し、内部の操作面だけはカード塗りを維持する", () => {
    const { getByTestId } = renderInspector();
    const inspector = getByTestId("chronicle-inspector");
    expect(inspector.className).not.toContain("bg-card");
    expect(inspector.querySelector('[class*="bg-card"]')).not.toBeNull();
  });
});

describe("ChronicleInspector — 下部アクションの narrow 縮退", () => {
  it("アクション行は @container（コンテナクエリの基準）", () => {
    const { getByTestId } = renderInspector();
    expect(getByTestId("inspector-actions").className).toContain("@container");
  });

  it("アクションのラベルは collapse クラス付き span で畳める", () => {
    const { getByTestId } = renderInspector();
    const spans =
      getByTestId("inspector-actions").querySelectorAll("button span");
    expect(spans.length).toBeGreaterThan(0);
    spans.forEach((s) => expect(s.className).toContain("@max-"));
  });

  it("非 scene の削除ボタンに title を付ける（アイコンのみ縮退時の識別）", () => {
    const { getByTestId } = renderInspector();
    // 非 scene・onOpenScene/onStamp/onPull 未指定なので、行内のボタンは削除のみ。
    const btn = getByTestId("inspector-actions").querySelector(
      "button",
    ) as HTMLButtonElement;
    expect(btn.getAttribute("title")).toBeTruthy();
  });
});

describe("ChronicleInspector の開始の粒度", () => {
  const hasNone = (isScene: boolean) => {
    const { getByRole } = renderInspector({ isScene });
    const select = getByRole("combobox", { name: "開始の粒度" });
    return Array.from(
      select.querySelectorAll("option"),
      (o) => o.value,
    ).includes("none");
  };

  it("出来事の開始を未指定にすると終了も含めて外す", () => {
    const onPatch = vi.fn();
    const { getByLabelText } = renderInspector({ isScene: false, onPatch });
    const select = getByLabelText("開始の粒度");
    expect(select.querySelector('option[value="none"]')).toBeEnabled();
    fireEvent.change(select, { target: { value: "none" } });
    expect(onPatch).toHaveBeenCalledWith({
      startTime: null,
      startMinute: null,
      startGranularity: "none",
      endTime: null,
      endMinute: null,
      endGranularity: "none",
    });
  });

  it("場面の欄には「なし」が残る", () => {
    expect(hasNone(true)).toBe(true);
  });
});

describe("ChronicleInspector の参加者の操作", () => {
  it("一覧の全件ではなく、足す・外すの操作を渡す", () => {
    const onChangeParticipants = vi.fn();
    const view = render(
      <ChronicleInspector
        event={ev()}
        laneOptions={[
          { id: "c1", name: "参加者1", type: "character" },
          { id: "c2", name: "参加者2", type: "character" },
        ]}
        locations={[]}
        scenes={[]}
        calendar={{ daysPerYear: 360, seasonBoundaries: [] }}
        allEvents={[]}
        participantIds={["c1"]}
        onChangeParticipants={onChangeParticipants}
        onPatch={() => {}}
        onDelete={() => {}}
        onClose={() => {}}
      />,
    );
    fireEvent.click(view.getByRole("button", { name: "外す" }));
    expect(onChangeParticipants).toHaveBeenLastCalledWith({ remove: "c1" });
    fireEvent.click(view.getByLabelText("＋参加レーン"));
    expect(onChangeParticipants).toHaveBeenLastCalledWith({ add: "c2" });
  });
});

describe("ChronicleInspector — 作者の開示場面", () => {
  it("選ぶと authorRevealSceneId で patch し、指定なしは空文字（解除）で patch する", () => {
    const onPatch = vi.fn();
    const { getByLabelText } = renderInspector({
      event: ev({ authorRevealSceneId: null }),
      authorRevealScenes: [{ id: "s2", title: "第二章" }],
      onPatch,
    });
    const select = getByLabelText("作者の開示場面") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "s2" } });
    expect(onPatch).toHaveBeenLastCalledWith({ authorRevealSceneId: "s2" });
    fireEvent.change(select, { target: { value: "" } });
    expect(onPatch).toHaveBeenLastCalledWith({ authorRevealSceneId: "" });
    // 作者の欄の選択は、旧欄の鍵を送らない。
    for (const [patch] of onPatch.mock.calls) {
      expect(Object.hasOwn(patch as object, "revealSceneId")).toBe(false);
    }
  });

  it("旧欄を変えた時、patch に作者の欄の鍵を含めない", () => {
    const onPatch = vi.fn();
    const { getByLabelText } = renderInspector({
      event: ev({ revealSceneId: null, authorRevealSceneId: "s2" }),
      scenes: [{ id: "s2", title: "第二章" }],
      authorRevealScenes: [{ id: "s2", title: "第二章" }],
      onPatch,
    });
    fireEvent.change(getByLabelText("開示シーン"), {
      target: { value: "s2" },
    });
    expect(onPatch).toHaveBeenCalledTimes(1);
    const [patch] = onPatch.mock.calls[0]!;
    expect(patch).toEqual({ revealSceneId: "s2" });
    expect(Object.hasOwn(patch as object, "authorRevealSceneId")).toBe(false);
  });

  it("候補はゴミ箱の外の場面（authorRevealScenes）だけで、旧欄の候補（scenes）は別に保つ", () => {
    const { getByLabelText } = renderInspector({
      event: ev(),
      scenes: [
        { id: "s2", title: "第二章" },
        { id: "trash", title: "ゴミ箱の場面" },
      ],
      authorRevealScenes: [{ id: "s2", title: "第二章" }],
    });
    const author = getByLabelText("作者の開示場面") as HTMLSelectElement;
    expect([...author.options].map((o) => o.textContent)).toEqual([
      "指定なし",
      "第二章",
    ]);
    const old = getByLabelText("開示シーン") as HTMLSelectElement;
    expect([...old.options].map((o) => o.textContent)).toContain(
      "ゴミ箱の場面",
    );
  });

  it("候補に無い場面（後からゴミ箱に入れた場面など）を指すとき、見つからない表示にし、解除できる", () => {
    const onPatch = vi.fn();
    const { getByLabelText } = renderInspector({
      event: ev({ authorRevealSceneId: "trashed" }),
      authorRevealScenes: [{ id: "s2", title: "第二章" }],
      onPatch,
    });
    const author = getByLabelText("作者の開示場面") as HTMLSelectElement;
    expect(author.value).toBe("trashed");
    expect(author.selectedOptions[0]?.textContent).toBe(
      "（見つからないシーン）",
    );
    fireEvent.change(author, { target: { value: "" } });
    expect(onPatch).toHaveBeenCalledWith({ authorRevealSceneId: "" });
  });
});

describe("ChronicleInspector — 作者の開示場面の優先関係の注記", () => {
  const NOTE = "作者の開示場面が選ばれているため、この欄は AI に使われません。";

  it("作者の欄が選ばれている間だけ、旧欄に注記を出し、旧欄から結び付ける", () => {
    const { getByLabelText, getByText } = renderInspector({
      event: ev({ authorRevealSceneId: "s2", revealSceneId: "s2" }),
      scenes: [{ id: "s2", title: "第二章" }],
      authorRevealScenes: [{ id: "s2", title: "第二章" }],
    });
    const old = getByLabelText("開示シーン") as HTMLSelectElement;
    const note = getByText(NOTE);
    expect(old.disabled).toBe(false);
    expect(old.getAttribute("aria-describedby")).toBe(note.id);
  });

  it("作者の欄が無い時は注記も結び付けも出さない", () => {
    const { getByLabelText, queryByText } = renderInspector({
      event: ev({ authorRevealSceneId: null, revealSceneId: "s2" }),
      scenes: [{ id: "s2", title: "第二章" }],
      authorRevealScenes: [{ id: "s2", title: "第二章" }],
    });
    expect(queryByText(NOTE)).toBeNull();
    expect(
      (getByLabelText("開示シーン") as HTMLSelectElement).hasAttribute(
        "aria-describedby",
      ),
    ).toBe(false);
  });

  it("作者の欄を解除すると注記が消え、旧欄は変えられたまま patch できる", () => {
    const onPatch = vi.fn();
    const { getByLabelText, queryByText, rerender } = render(
      <ChronicleInspector
        event={ev({ authorRevealSceneId: "s2" })}
        laneOptions={[]}
        locations={[]}
        scenes={[{ id: "s2", title: "第二章" }]}
        authorRevealScenes={[{ id: "s2", title: "第二章" }]}
        calendar={{ daysPerYear: 360, seasonBoundaries: [] }}
        allEvents={[]}
        onPatch={onPatch}
        onDelete={() => {}}
        onClose={() => {}}
      />,
    );
    expect(queryByText(NOTE)).not.toBeNull();
    rerender(
      <ChronicleInspector
        event={ev({ authorRevealSceneId: null })}
        laneOptions={[]}
        locations={[]}
        scenes={[{ id: "s2", title: "第二章" }]}
        authorRevealScenes={[{ id: "s2", title: "第二章" }]}
        calendar={{ daysPerYear: 360, seasonBoundaries: [] }}
        allEvents={[]}
        onPatch={onPatch}
        onDelete={() => {}}
        onClose={() => {}}
      />,
    );
    expect(queryByText(NOTE)).toBeNull();
    fireEvent.change(getByLabelText("開示シーン"), {
      target: { value: "s2" },
    });
    expect(onPatch).toHaveBeenLastCalledWith({ revealSceneId: "s2" });
  });
});

describe("ChronicleInspector — 作者の開示場面の説明文", () => {
  it("画面の既定文が ja.json の authorRevealDesc と一致する", () => {
    const source = readFileSync(
      "src/features/chronicle/ChronicleInspector.tsx",
      "utf8",
    );
    const match = source.match(/"chronicle\.authorRevealDesc",\s*"([^"]+)"/);
    expect(match).not.toBeNull();
    const ja = JSON.parse(readFileSync("src/locales/ja.json", "utf8")) as {
      chronicle: { authorRevealDesc: string };
    };
    expect(match?.[1]).toBe(ja.chronicle.authorRevealDesc);
  });
});

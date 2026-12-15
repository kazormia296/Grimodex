// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import i18next from "i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCodexStore } from "@/features/codex/codexStore";
import * as visibility from "@/features/codex/context/codexHiddenFromAi";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import { listPhasesByEntryIds, updatePhase } from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { getProject } from "@/features/project/api";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { seedWritableProject } from "@/test-utils/writableProject";
import { generateInlineAi } from "./inlineAiApi";
import { buildInlineAiContextForSend } from "./inlineAiContext";
import { useInlineAiStore } from "./inlineAiStore";
import { useInlineAiDiff } from "./useInlineAiDiff";

const readRows = vi.hoisted(() => vi.fn());
vi.mock("@/db/client", () => ({
  db: {
    select: (columns: object) => ({
      from: () => ({ where: () => readRows(Object.keys(columns)) }),
    }),
  },
}));
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: vi.fn(),
  updatePhase: vi.fn(),
}));
vi.mock("@/features/project/api", () => ({
  getProject: vi.fn(async () => ({ language: "ja" })),
}));
vi.mock("./inlineAiApi", () => ({ generateInlineAi: vi.fn() }));

const entries = [
  { id: "a", name: "翠塔", summary: "紺の鐘" },
  { id: "b", name: "灯台", summary: " 白い壁\n丸い窓 " },
];
const command = {
  id: "custom",
  label: "指示",
  description: "",
  mode: "insert",
  needsSelection: false,
} as const;
const phase = {
  id: "ph",
  entryId: "a",
  anchorNodeId: "s",
  label: "変化",
  contextModeOverride: "mentioned",
  summaryOverride: "銀の鈴",
  contentOverride: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  version: 0,
};
const send = vi.mocked(generateInlineAi);
const phases = vi.mocked(listPhasesByEntryIds);

function setup() {
  const editor = new Editor({
    extensions: [StarterKit],
    content: "<p>朝。</p>",
  });
  const projection = {
    keyRef: { current: "scene:s" },
    readyRef: { current: true },
    writableRef: { current: true },
  };
  const { result, unmount } = renderHook(() =>
    useInlineAiDiff(editor, null, projection),
  );
  const rows = entries.map((entry) => ({ ...entry, contextMode: "mentioned" }));
  readRows.mockImplementation(async (keys: (keyof (typeof rows)[number])[]) =>
    rows.map((row) => Object.fromEntries(keys.map((key) => [key, row[key]]))),
  );
  function publishEntries() {
    useCodexStore.setState({
      entries: rows.map((row) => ({
        ...row,
        projectId: "p",
        parentId: null,
        type: "item",
        aliases: null,
        excludedAliases: null,
        readings: null,
        content: "",
        icon: null,
        tagsCache: null,
        childrenBudget: "compact",
        sourceChatMessageId: null,
        notes: null,
        createdAt: phase.createdAt,
        updatedAt: phase.updatedAt,
        version: 0,
      })),
    });
  }
  async function generate(matchedCodexIds = ["a"]) {
    const context = await buildInlineAiContextForSend({
      editor,
      projectId: "p",
      sceneId: "s",
      projectTitle: "作品",
      sceneTitle: "場面",
      matchedCodexIds,
      codexEntries: entries,
      arg: "続きを",
    });
    await act(() => result.current.generate(command, context));
    expect(send).toHaveBeenCalledTimes(1);
  }
  async function retry() {
    await act(async () => {
      await result.current.retry();
      await vi.runAllTimersAsync();
    });
  }
  return {
    editor,
    projection,
    rows,
    publishEntries,
    result,
    unmount,
    generate,
    retry,
  };
}

function expectBlocked() {
  expect(send).toHaveBeenCalledTimes(1);
  expect(useInlineAiStore.getState()).toMatchObject({
    status: "error",
    error: i18next.t("inlineAi.generateFailed"),
  });
}

describe("インライン AI の再試行で Codex の除外を反映する", () => {
  let h: ReturnType<typeof setup>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    seedWritableProject();
    useTreeStore.setState({ activeSceneId: "s", projectId: "p" });
    useSettingsStore.setState({ cache: { "aiPrompt.custom.inline": "短く" } });
    usePhaseStore.setState({
      resolutionMode: "reading",
      projectResolutionModeMissing: false,
      sceneTimeIndex: {
        ...buildSceneTimeIndex([]),
        readingOrder: new Map([["s", 0]]),
        liveSceneCount: 1,
      },
    });
    phases.mockReset().mockResolvedValue([]);
    send.mockResolvedValue({
      text: "",
      model: "test",
      stopReason: "end_turn",
      promptText: "指示",
    });
    h = setup();
  });

  afterEach(() => {
    h.unmount();
    h.editor.destroy();
    useInlineAiStore.getState().reset();
    useCodexStore.setState(useCodexStore.getInitialState());
    usePhaseStore.setState(usePhaseStore.getInitialState());
    useSettingsStore.setState(useSettingsStore.getInitialState());
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("除外後は再試行の引数全体にも項目名と要約が残らない", async () => {
    await h.generate();
    expect(send.mock.calls[0][1].codexSummaries).toBe("- 翠塔: 紺の鐘");
    h.rows[0].contextMode = "hidden";
    await h.retry();
    expect(send).toHaveBeenCalledTimes(2);
    const args = send.mock.calls[1];
    expect.soft(args[1].codexSummaries).toBe("");
    expect(JSON.stringify(args)).not.toMatch(/翠塔|紺の鐘/);
  });

  it("2 項目のうち除外した行だけを落とし、残りの要約を更新しない", async () => {
    await h.generate(["b", "a"]);
    expect(send.mock.calls[0][1].codexSummaries).toBe(
      "- 翠塔: 紺の鐘\n- 灯台: 白い壁\n丸い窓",
    );
    h.rows[0].contextMode = "hidden";
    h.rows[1].summary = "別の文";
    await h.retry();
    expect(send.mock.calls[1][1].codexSummaries).toBe("- 灯台: 白い壁\n丸い窓");
  });

  it("除外がなければ初回と同じ context を由来なしで送る", async () => {
    await h.generate(["b", "a"]);
    expect(send.mock.calls[0][1]).toStrictEqual({
      projectTitle: "作品",
      sceneTitle: "場面",
      sceneText: "朝。",
      codexSummaries: "- 翠塔: 紺の鐘\n- 灯台: 白い壁\n丸い窓",
      selectedText: undefined,
      cursorContext: "【カーソル】朝。",
      arg: "続きを",
      customInstruction: "短く",
    });
    await h.retry();
    expect(send.mock.calls[1][1]).toStrictEqual(send.mock.calls[0][1]);
  });

  it("場面で公開していた Phase を hidden に戻したらその行を落とす", async () => {
    // AI の解決は hidden の Phase を飛ばすため、公開元をこの Phase だけにする。
    h.rows[0].contextMode = "hidden";
    phases.mockResolvedValue([phase]);
    await h.generate();
    expect(send.mock.calls[0][1].codexSummaries).toBe("- 翠塔: 銀の鈴");
    phases.mockResolvedValue([{ ...phase, contextModeOverride: "hidden" }]);
    await h.retry();
    expect(send.mock.calls[1][1].codexSummaries).toBe("");
  });

  it("base が hidden なら解除した Phase の要約と同じ行だけを残す", async () => {
    h.rows[0].contextMode = "hidden";
    phases.mockResolvedValue([phase]);
    await h.generate();
    expect(send.mock.calls[0][1].codexSummaries).toBe("- 翠塔: 銀の鈴");
    phases.mockResolvedValue([{ ...phase, summaryOverride: "金の鈴" }]);
    await h.retry();
    expect(send.mock.calls[1][1].codexSummaries).toBe("");
    phases.mockResolvedValue([phase]);
    await h.retry();
    expect(send.mock.calls[2][1].codexSummaries).toBe("- 翠塔: 銀の鈴");
  });

  it("Phase 解除 → base 公開：元の Phase を hidden にしたらその要約を送らない", async () => {
    h.rows[0].contextMode = "hidden";
    phases.mockResolvedValue([phase]);
    await h.generate();
    expect(send.mock.calls[0][1].codexSummaries).toBe("- 翠塔: 銀の鈴");

    h.rows[0].contextMode = "mentioned";
    phases.mockResolvedValue([{ ...phase, contextModeOverride: "hidden" }]);
    await h.retry();
    expect(send).toHaveBeenCalledTimes(2);
    expect.soft(send.mock.calls[1][1].codexSummaries).toBe("");
    expect(JSON.stringify(send.mock.calls[1])).not.toMatch(
      /翠塔|銀の鈴|紺の鐘/,
    );
  });

  it("Phase の取得中に base の除外が保存され store に反映されたら送らない", async () => {
    h.publishEntries();
    await h.generate();
    expect(send.mock.calls[0][1].codexSummaries).toBe("- 翠塔: 紺の鐘");
    phases.mockImplementationOnce(async () => {
      h.rows[0].contextMode = "hidden";
      h.publishEntries();
      return [];
    });
    await h.retry();
    expect(send).toHaveBeenCalledTimes(2);
    expect.soft(send.mock.calls[1][1].codexSummaries).toBe("");
    expect(JSON.stringify(send.mock.calls[1])).not.toMatch(/翠塔|紺の鐘/);
  });

  it("base 公開 → base 公開：要約を編集しても初回のまま送る", async () => {
    await h.generate();
    h.rows[0].summary = "灰色の鐘";
    h.publishEntries();
    await h.retry();
    expect(send.mock.calls[1][1]).toStrictEqual(send.mock.calls[0][1]);
  });

  it("base 公開 → Phase 解除：今の行と一致した時だけ残す", async () => {
    await h.generate();
    h.rows[0].contextMode = "hidden";
    phases.mockResolvedValue([phase]);
    await h.retry();
    expect(send.mock.calls[1][1].codexSummaries).toBe("");
    phases.mockResolvedValue([{ ...phase, summaryOverride: "紺の鐘" }]);
    await h.retry();
    expect(send.mock.calls[2][1]).toStrictEqual(send.mock.calls[0][1]);
  });

  it("Phase 解除 → base 公開：今の行と一致すれば残す", async () => {
    h.rows[0].contextMode = "hidden";
    phases.mockResolvedValue([phase]);
    await h.generate();
    h.rows[0].contextMode = "mentioned";
    h.rows[0].summary = " 銀の鈴 ";
    phases.mockResolvedValue([]);
    await h.retry();
    expect(send.mock.calls[1][1]).toStrictEqual(send.mock.calls[0][1]);
  });

  it("Phase 解除 → Phase 解除：base の hidden では落とさず、改名なら落とす", async () => {
    h.rows[0].contextMode = "hidden";
    h.publishEntries();
    phases.mockResolvedValue([phase]);
    await h.generate();
    await h.retry();
    expect(send.mock.calls[1][1]).toStrictEqual(send.mock.calls[0][1]);
    h.rows[0].name = "藍塔";
    h.publishEntries();
    await h.retry();
    expect(send.mock.calls[2][1].codexSummaries).toBe("");
    expect(JSON.stringify(send.mock.calls[2])).not.toMatch(/翠塔|藍塔|銀の鈴/);
  });

  it("store だけが hidden でも初回に base 公開だった行だけを落とす", async () => {
    await h.generate(["a", "b"]);
    h.rows[0].contextMode = "hidden";
    h.publishEntries();
    h.rows[0].contextMode = "mentioned";
    await h.retry();
    expect(send.mock.calls[1][1].codexSummaries).toBe("- 灯台: 白い壁\n丸い窓");
  });

  it.each(["selectedEntry", "completionTargets"])(
    "絞り込みで一覧から外れた項目も %s の更新で判定し直す",
    async (field) => {
      h.publishEntries();
      const [entry] = useCodexStore.getState().entries;
      useCodexStore.setState({ entries: [] });
      await h.generate();
      phases.mockImplementationOnce(async () => {
        h.rows[0].contextMode = "hidden";
        const updated = { ...entry, contextMode: "hidden" };
        useCodexStore.setState(
          field === "selectedEntry"
            ? { selectedEntry: updated }
            : { completionTargets: [updated] },
        );
        return [];
      });
      await h.retry();
      expect(readRows).toHaveBeenCalledTimes(3);
      expect(send.mock.calls[1][1].codexSummaries).toBe("");
    },
  );

  it("判定中の削除を反映して残りだけを送る", async () => {
    h.publishEntries();
    await h.generate(["a", "b"]);
    phases.mockImplementationOnce(async () => {
      h.rows.shift();
      h.publishEntries();
      return [];
    });
    await h.retry();
    expect(send.mock.calls[1][1].codexSummaries).toBe("- 灯台: 白い壁\n丸い窓");
  });

  it.each(["name", "summary"] as const)(
    "判定中に base の %s が変わったら Phase 解除元の行を照合し直す",
    async (field) => {
      h.rows[0].contextMode = "hidden";
      phases.mockResolvedValue([{ ...phase, summaryOverride: null }]);
      h.publishEntries();
      await h.generate();
      expect(send.mock.calls[0][1].codexSummaries).toBe("- 翠塔: 紺の鐘");
      phases.mockImplementationOnce(async () => {
        h.rows[0][field] = "変更後";
        h.publishEntries();
        return [{ ...phase, summaryOverride: null }];
      });
      await h.retry();
      expect(send.mock.calls[1][1].codexSummaries).toBe("");
      expect(readRows).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    ["除外", [{ ...phase, contextModeOverride: "hidden" }]],
    ["要約", [{ ...phase, summaryOverride: "金の鈴" }]],
    ["起点", [{ ...phase, anchorNodeId: null }]],
    ["削除", []],
    [
      "追加・同順位",
      [phase, { ...phase, id: "pz", summaryOverride: "金の鈴" }],
    ],
    [
      "追加・作成日時",
      [
        phase,
        {
          ...phase,
          id: "pa",
          createdAt: "2026-01-02T00:00:00Z",
          summaryOverride: "金の鈴",
        },
      ],
    ],
  ] as const)("判定中の Phase の%sを読み直す", async (_, changed) => {
    h.rows[0].contextMode = "hidden";
    phases.mockResolvedValue([phase]);
    await h.generate();
    expect(send.mock.calls[0][1].codexSummaries).toBe("- 翠塔: 銀の鈴");
    phases.mockImplementationOnce(async () => {
      phases.mockResolvedValue([...changed]);
      usePhaseStore.setState({ phasesByEntry: { a: [...changed] } });
      return [phase];
    });
    await h.retry();
    expect(send.mock.calls[1][1].codexSummaries).toBe("");
    expect(readRows).toHaveBeenCalledTimes(3);
  });

  it("まだ開いていない項目の updatePhase でも保存を検知する", async () => {
    h.rows[0].contextMode = "hidden";
    phases.mockResolvedValue([phase]);
    await h.generate();
    expect(usePhaseStore.getState().phasesByEntry.a).toBeUndefined();
    const saved = { ...phase, contextModeOverride: "hidden", version: 1 };
    vi.mocked(updatePhase).mockResolvedValueOnce(saved);
    phases.mockImplementationOnce(async () => {
      await usePhaseStore
        .getState()
        .updatePhase(
          phase.id,
          { contextModeOverride: "hidden" },
          { baseVersion: 0 },
        );
      phases.mockResolvedValue([saved]);
      return [phase];
    });
    await h.retry();
    expect(usePhaseStore.getState().phasesByEntry.a).toEqual([]);
    expect(send.mock.calls[1][1].codexSummaries).toBe("");
  });

  it.each(["sceneTimeIndex", "resolutionMode", "projectResolutionModeMissing"])(
    "解決直後の %s の変更も送信前に検知する",
    async (field) => {
      h.rows[0].contextMode = "hidden";
      // 起点 t は読む順では s より前、物語時間では s より後。
      usePhaseStore.setState({
        sceneTimeIndex: {
          ...buildSceneTimeIndex([]),
          readingOrder: new Map([
            ["t", 0],
            ["s", 1],
          ]),
          inheritedStoryOrder: new Map([
            ["s", "a0"],
            ["t", "a1"],
          ]),
          liveSceneCount: 2,
        },
      });
      phases.mockResolvedValue([{ ...phase, anchorNodeId: "t" }]);
      await h.generate();
      expect(send.mock.calls[0][1].codexSummaries).toBe("- 翠塔: 銀の鈴");
      const resolve = visibility.resolveCodexForAi;
      vi.spyOn(visibility, "resolveCodexForAi").mockImplementationOnce(
        async (input) => {
          const decision = await resolve(input);
          if (field === "sceneTimeIndex")
            usePhaseStore.getState().recomputeSceneOrder([]);
          if (field === "resolutionMode")
            usePhaseStore.getState().setResolutionMode("story");
          if (field === "projectResolutionModeMissing") {
            usePhaseStore.setState({ projectResolutionModeMissing: true });
          }
          return decision;
        },
      );
      await h.retry();
      expect(readRows).toHaveBeenCalledTimes(3);
      expect(send.mock.calls[1][1].codexSummaries).toBe("");
    },
  );

  it("3回目で安定したら生成は1回だけ再試行する", async () => {
    await h.generate();
    const reload = async () => {
      usePhaseStore.setState({ phasesByEntry: { a: [] } });
      return [];
    };
    phases.mockImplementationOnce(reload).mockImplementationOnce(reload);
    await h.retry();
    expect(readRows).toHaveBeenCalledTimes(4);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toStrictEqual(send.mock.calls[0][1]);
  });

  it("対象の信号が3回とも変わると打ち切り、送らない", async () => {
    await h.generate();
    phases.mockImplementation(async () => {
      usePhaseStore.setState({ phasesByEntry: { a: [] } });
      return [];
    });
    await h.retry();
    expectBlocked();
    expect(readRows).toHaveBeenCalledTimes(4);
  });

  it("対象外の項目と Phase の更新では判定を繰り返さず初回と同じ内容を送る", async () => {
    h.publishEntries();
    await h.generate();
    phases.mockImplementation(async () => {
      useCodexStore.setState(({ entries: [a, b] }) => ({
        entries: [a, { ...b, contextMode: "hidden" }],
      }));
      usePhaseStore.setState({ phasesByEntry: { b: [] } });
      return [];
    });
    await h.retry();
    expect(send.mock.calls[1][1]).toStrictEqual(send.mock.calls[0][1]);
    expect(readRows).toHaveBeenCalledTimes(2);
  });

  it("判定が失敗したら送らず、例外の詳細は表示しない", async () => {
    await h.generate();
    phases.mockRejectedValueOnce(new Error("非公開の詳細"));
    await h.retry();
    expectBlocked();
  });

  it("由来がない空でない要約は再送しない", async () => {
    await act(() =>
      h.result.current.generate(command, {
        projectTitle: "作品",
        sceneTitle: "場面",
        sceneText: "朝。",
        codexSummaries: "- 翠塔: 紺の鐘",
      }),
    );
    await h.retry();
    expectBlocked();
  });

  it("判定中に中止したら再送せず中止後の状態を保つ", async () => {
    await h.generate();
    phases.mockImplementationOnce(async () => {
      h.result.current.rejectOrAbort();
      return [];
    });
    await h.retry();
    expect(send).toHaveBeenCalledTimes(1);
    expect(useInlineAiStore.getState().status).toBe("diffShown");
  });

  it("除外を解除して再試行すると元の要約が戻る", async () => {
    await h.generate();
    h.rows[0].contextMode = "hidden";
    await h.retry();
    expect(send.mock.calls[1][1].codexSummaries).toBe("");
    h.rows[0].contextMode = "mentioned";
    await h.retry();
    expect(send.mock.calls[2][1].codexSummaries).toBe("- 翠塔: 紺の鐘");
  });

  it("showProvidedText の提案から再試行すると前の依頼にも除外を反映する", async () => {
    await h.generate();
    act(() => {
      h.result.current.reject();
      expect(
        h.result.current.showProvidedText("別案", { mode: "insert" }),
      ).toBe(true);
    });
    h.rows[0].contextMode = "hidden";
    await h.retry();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toEqual(command);
    expect(send.mock.calls[1][1].codexSummaries).toBe("");
    expect(JSON.stringify(send.mock.calls[1])).not.toMatch(/翠塔|紺の鐘|別案/);
  });

  it("判定中に projectEpoch が進んだら送らない", async () => {
    await h.generate();
    phases.mockImplementationOnce(async () => {
      usePhaseStore.getState().resetForProject();
      return [];
    });
    await h.retry();
    expectBlocked();
  });

  it("削除された項目を落とす", async () => {
    await h.generate();
    h.rows.shift();
    await h.retry();
    expect(send.mock.calls[1][1].codexSummaries).toBe("");
  });

  it("元の作品・場面で要約だけを判定し、未判定の行を落とす", async () => {
    await h.generate();
    const resolve = vi
      .spyOn(visibility, "resolveCodexForAi")
      .mockResolvedValue({
        hidden: new Set(),
        texts: new Map(),
      });
    await h.retry();
    expect(resolve).toHaveBeenCalledWith({
      entryIds: ["a"],
      projectId: "p",
      sceneId: "s",
      withNames: true,
    });
    expect(send.mock.calls[1][1].codexSummaries).toBe("");
  });

  it("再試行の作品情報の取得中に除外されても送信前に落とす", async () => {
    await h.generate();
    vi.mocked(getProject).mockImplementationOnce(async () => {
      h.rows[0].contextMode = "hidden";
      return undefined;
    });
    await h.retry();
    expect(send.mock.calls[1][1].codexSummaries).toBe("");
  });

  it("判定が遅れて失敗しても後発の提案を閉じずエラーにもしない", async () => {
    await h.generate();
    phases.mockImplementationOnce(async () => {
      h.result.current.reject();
      h.result.current.showProvidedText("別案", { mode: "insert" });
      throw new Error("前の判定の失敗");
    });
    await h.retry();
    expect(send).toHaveBeenCalledTimes(1);
    expect(useInlineAiStore.getState()).toMatchObject({
      status: "diffShown",
      activeCommandId: "agent-prose",
    });
  });

  it.each(["場面変更", "書き込み不可", "読み取り専用", "画面を閉じる"])(
    "判定中に%sなら送らずに取り消す",
    async (change) => {
      await h.generate();
      phases.mockImplementationOnce(async () => {
        if (change === "場面変更") h.projection.keyRef.current = "scene:next";
        if (change === "書き込み不可") h.projection.writableRef.current = false;
        if (change === "読み取り専用") h.editor.setEditable(false, false);
        if (change === "画面を閉じる") h.unmount();
        return [];
      });
      await h.retry();
      expect(send).toHaveBeenCalledTimes(1);
      expect(useInlineAiStore.getState().status).toBe("idle");
    },
  );
});

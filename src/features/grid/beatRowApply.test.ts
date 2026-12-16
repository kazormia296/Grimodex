// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import {
  addBeatInputMark,
  beatInputKey,
  beatInputScope,
  removeBeatInputMark,
} from "@/features/editor/beat/beatInputState";
import {
  _resetGridBeatMutationQueueForTests,
  isGridBeatMutationRunning,
  isGridBeatPending,
  runGridBeatMutation,
} from "@/features/editor/beat/gridBeatMutationQueue";
import {
  isUnplacedBeatLoading,
  useBeginUnplacedBeatLoad,
} from "@/features/editor/beat/unplacedBeatLoad";
import {
  beatDocOf,
  clearAllUnplacedBeatBases,
  getUnplacedBeatBasis,
  recordUnplacedBeatBasis,
} from "@/features/editor/beat/unplacedBeatBasis";
import {
  isUnplacedBeatListReplacedSince,
  unplacedBeatListMark,
  useUnplacedBeatsStore,
  type UnplacedBeat,
} from "@/features/editor/beat/unplacedBeatsStore";
import { useTabStore } from "@/features/editor/tabStore";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  applyReceivedBeatRows,
  decideBeatRowAction,
  resetBeatRowPreviewSeenForTests,
  type BeatRowFacts,
} from "./beatRowApply";
import {
  beginGridVirtualRowEditing,
  resetGridVirtualEditingForTests,
} from "./gridVirtualEditingStore";
import type { BeatRow } from "./readBeatRows";

// AI の停止は、実物の AI の状態を組み立てず、この試験の集合で決める（停止の判定の分岐だけを確かめる）。
const { lockedScenes } = vi.hoisted(() => ({
  lockedScenes: new Set<string>(),
}));
vi.mock(
  "@/features/editor/inlineAi/inlineAiPeerGuard",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/editor/inlineAi/inlineAiPeerGuard")
    >()),
    isUnplacedBeatEditingLocked: (sceneId: string) => lockedScenes.has(sceneId),
  }),
);

const SCENE = "scene-a";

// 置き場の一件（欄の形）。
const beat = (id: string, text: string): UnplacedBeat => ({
  id,
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [{ type: "text", text }],
});

// 行の形（DB の行を読んだ後の形）。beats は JSON の配列として渡す。
const row = (
  beats: UnplacedBeat[] | null,
  version: number,
  overrides: Partial<BeatRow> = {},
): BeatRow => ({
  id: SCENE,
  projectId: "p1",
  parentId: null,
  nodeType: "scene",
  archivedAt: null,
  fileBacked: false,
  version,
  beats: beats as unknown as BeatRow["beats"],
  ...overrides,
});

// 読込み済みの場面（列 [A]、基点は版 4）を作る。
function hydrateWithA() {
  useUnplacedBeatsStore.getState().setBeats(SCENE, [beat("a", "A")], "load");
  recordUnplacedBeatBasis(SCENE, 4, beatDocOf([beat("a", "A")]));
}

const storeIds = () =>
  useUnplacedBeatsStore
    .getState()
    .getBeats(SCENE)
    .map((b) => b.id);

const facts = (overrides: Partial<BeatRowFacts> = {}): BeatRowFacts => ({
  nodeType: "scene",
  archived: false,
  version: 5,
  rowDoc: "[ROW]",
  busy: false,
  hydrated: true,
  basis: { version: 4, doc: "[BASE]" },
  storeDoc: "[BASE]",
  seenVersion: -1,
  ...overrides,
});

describe("受けた行の判定（純関数）", () => {
  it.each<[string, Partial<BeatRowFacts>, string]>([
    ["場面でない行は採らない", { nodeType: "note" }, "none"],
    ["削除された行は採らない", { archived: true }, "none"],
    ["列を判定できない行（beats が null）は保留する", { rowDoc: null }, "none"],
    [
      "窓が仕事中（編集・読込み・書込み・途中入力・変換など）の間は保留する",
      { busy: true },
      "none",
    ],
    ["読込み済みなのに基点が無い時は保留する", { basis: undefined }, "none"],
    [
      "置き場が基点と違う（未保存の差）時は保留する",
      { storeDoc: "[LOCAL]" },
      "none",
    ],
    ["古い版の行は採らない", { version: 3 }, "none"],
    [
      "同じ版は内容が違っても何も書かない",
      { version: 4, rowDoc: "[ROW]" },
      "none",
    ],
    [
      "新しい版で内容が同じなら、版だけ進める",
      { rowDoc: "[BASE]" },
      "record-version",
    ],
    ["新しい版で内容が違えば採る", {}, "apply"],
    [
      "読込み前の場面は、新しい版の一覧だけを更新する",
      { hydrated: false, basis: undefined, storeDoc: null },
      "preview-only",
    ],
    [
      "読込み前の場面で、見た版以下の行は何もしない",
      { hydrated: false, basis: undefined, storeDoc: null, seenVersion: 5 },
      "none",
    ],
  ])("%s", (_name, overrides, expected) => {
    expect(decideBeatRowAction(facts(overrides))).toBe(expected);
  });
});

describe("受けた行の反映（置き場・基点・一覧）", () => {
  beforeEach(() => {
    useUnplacedBeatsStore.setState({ sceneBeats: {} });
    clearAllUnplacedBeatBases();
    _resetGridBeatMutationQueueForTests();
    resetGridVirtualEditingForTests();
    resetBeatRowPreviewSeenForTests();
    useTabStore.setState({
      activeTabId: null,
      tabs: [],
      secondaryActiveTabId: null,
      secondaryTabs: [],
      secondaryGroupOpen: false,
    });
    useTreeStore.setState({ nodePreviews: {}, activeSceneId: "" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("読込み済みの場面：新しい版で内容が違えば、置き場・基点・一覧を同じ行から更新し、通知は出さない", () => {
    hydrateWithA();
    const notified = vi.fn();
    const stop = useUnplacedBeatsStore.getState().subscribe(SCENE, notified);
    const next = [beat("a", "A"), beat("b", "B")];

    applyReceivedBeatRows(new Map([[SCENE, row(next, 5)]]));
    stop();

    expect(storeIds()).toEqual(["a", "b"]);
    expect(getUnplacedBeatBasis(SCENE)).toEqual({
      version: 5,
      doc: beatDocOf(next),
    });
    expect(
      useTreeStore.getState().nodePreviews[SCENE]?.unplacedBeatIds,
    ).toEqual(["a", "b"]);
    expect(notified).not.toHaveBeenCalled();
  });

  it("同じ内容の行は、置き場にも一覧にも書かず、置き場の印も進めない（版だけ進める）", () => {
    hydrateWithA();
    const mark = unplacedBeatListMark(SCENE);

    applyReceivedBeatRows(new Map([[SCENE, row([beat("a", "A")], 5)]]));

    expect(isUnplacedBeatListReplacedSince(SCENE, mark)).toBe(false);
    expect(useTreeStore.getState().nodePreviews[SCENE]).toBeUndefined();
    expect(getUnplacedBeatBasis(SCENE)?.version).toBe(5);
  });

  it("古い版の行は、置き場も基点も戻さない", () => {
    hydrateWithA();

    applyReceivedBeatRows(new Map([[SCENE, row([beat("z", "Z")], 3)]]));

    expect(storeIds()).toEqual(["a"]);
    expect(getUnplacedBeatBasis(SCENE)?.version).toBe(4);
  });

  it("同じ版で内容が違う行は保留する（置き場も基点も変えない）", () => {
    hydrateWithA();

    applyReceivedBeatRows(new Map([[SCENE, row([beat("z", "Z")], 4)]]));

    expect(storeIds()).toEqual(["a"]);
    expect(getUnplacedBeatBasis(SCENE)?.version).toBe(4);
  });

  it("列を判定できない行（beats が null）は、一覧も置き場も触らない", () => {
    hydrateWithA();

    applyReceivedBeatRows(new Map([[SCENE, row(null, 5)]]));

    expect(storeIds()).toEqual(["a"]);
    expect(useTreeStore.getState().nodePreviews[SCENE]).toBeUndefined();
  });

  it("読込み前の場面は、一覧だけ更新し、置き場と基点は作らない（空文は除き、上限は 8 件）", () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      beat(`b${i}`, i === 0 ? "" : `本文${i}`),
    );

    applyReceivedBeatRows(new Map([[SCENE, row(many, 5)]]));

    expect(
      Object.prototype.hasOwnProperty.call(
        useUnplacedBeatsStore.getState().sceneBeats,
        SCENE,
      ),
    ).toBe(false);
    expect(getUnplacedBeatBasis(SCENE)).toBeUndefined();
    const items = JSON.parse(
      useTreeStore.getState().nodePreviews[SCENE]?.unplaced ?? "[]",
    ) as string[];
    expect(items).toHaveLength(8);
    expect(items[0]).toBe("本文1");
  });

  it("編集中の場面（カードの編集や追加欄）には、受けた行を反映しない", () => {
    hydrateWithA();
    const release = beginGridVirtualRowEditing(SCENE);

    applyReceivedBeatRows(
      new Map([[SCENE, row([beat("a", "A"), beat("b", "B")], 5)]]),
    );
    release();

    expect(storeIds()).toEqual(["a"]);
    expect(getUnplacedBeatBasis(SCENE)?.version).toBe(4);
  });

  it("書込みの実行中の場面には、受けた行を反映しない", async () => {
    hydrateWithA();
    let finish!: () => void;
    const hold = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const running = runGridBeatMutation(SCENE, () => hold);

    applyReceivedBeatRows(
      new Map([[SCENE, row([beat("a", "A"), beat("b", "B")], 5)]]),
    );
    expect(storeIds()).toEqual(["a"]);

    finish();
    await running;
  });

  it("読込みの保留の中の場面には、受けた行を反映しない（読込みが終わるまで）", async () => {
    hydrateWithA();
    const { result, unmount } = renderHook(() => useBeginUnplacedBeatLoad());
    const load = result.current(SCENE);
    expect(isUnplacedBeatLoading(SCENE)).toBe(true);
    try {
      applyReceivedBeatRows(
        new Map([[SCENE, row([beat("a", "A"), beat("b", "B")], 5)]]),
      );
      expect(storeIds()).toEqual(["a"]);
      expect(getUnplacedBeatBasis(SCENE)?.version).toBe(4);
    } finally {
      load.cancel();
      unmount();
    }
    await Promise.resolve();
    expect(isUnplacedBeatLoading(SCENE)).toBe(false);
  });

  it("途中入力の印だけ（列を伴わない入力中の欄）でも、受けた行を反映しない", () => {
    hydrateWithA();
    const owner = {};
    addBeatInputMark(owner, beatInputKey(beatInputScope(), SCENE));
    try {
      expect(isGridBeatPending(SCENE)).toBe(true);
      expect(isGridBeatMutationRunning(SCENE)).toBe(false);
      applyReceivedBeatRows(
        new Map([[SCENE, row([beat("a", "A"), beat("b", "B")], 5)]]),
      );
      expect(storeIds()).toEqual(["a"]);
      expect(getUnplacedBeatBasis(SCENE)?.version).toBe(4);
    } finally {
      removeBeatInputMark(owner);
    }
  });

  it("AI の編集が止めている場面には、受けた行を反映しない", () => {
    hydrateWithA();
    lockedScenes.add(SCENE);
    try {
      applyReceivedBeatRows(
        new Map([[SCENE, row([beat("a", "A"), beat("b", "B")], 5)]]),
      );
      expect(storeIds()).toEqual(["a"]);
      expect(getUnplacedBeatBasis(SCENE)?.version).toBe(4);
    } finally {
      lockedScenes.delete(SCENE);
    }
  });

  it("置き場が基点と違う（この窓に未保存の変更がある）場面には、受けた行を反映しない", () => {
    hydrateWithA();
    useUnplacedBeatsStore
      .getState()
      .setBeats(SCENE, [beat("a", "A"), beat("x", "未保存")]);
    applyReceivedBeatRows(
      new Map([[SCENE, row([beat("a", "A"), beat("b", "B")], 5)]]),
    );
    expect(storeIds()).toEqual(["a", "x"]);
    expect(getUnplacedBeatBasis(SCENE)?.version).toBe(4);
  });

  it("読込み前の場面の一覧の版は、プロジェクトごとに比べる（別のプロジェクトの古い版で止めない）", () => {
    applyReceivedBeatRows(
      new Map([[SCENE, row([beat("x", "X")], 9, { projectId: "p1" })]]),
    );
    applyReceivedBeatRows(
      new Map([[SCENE, row([beat("y", "Y")], 3, { projectId: "p2" })]]),
    );

    const items = JSON.parse(
      useTreeStore.getState().nodePreviews[SCENE]?.unplaced ?? "[]",
    ) as string[];
    expect(items).toEqual(["Y"]);
  });

  it("木のアクティブな場面（詳細に出ている場面）には、グループに出ていなくても受けた行を反映しない", () => {
    hydrateWithA();
    useTreeStore.setState({ activeSceneId: SCENE });

    applyReceivedBeatRows(
      new Map([[SCENE, row([beat("a", "A"), beat("b", "B")], 5)]]),
    );

    expect(storeIds()).toEqual(["a"]);
    expect(getUnplacedBeatBasis(SCENE)?.version).toBe(4);
  });

  it("第 2 群の編集面に出ている場面には、受けた行を反映しない", () => {
    hydrateWithA();
    useTabStore.setState({
      secondaryGroupOpen: true,
      secondaryActiveTabId: SCENE,
      secondaryTabs: [
        { nodeId: SCENE, isPreview: false, contentType: "scene" },
      ],
    });

    applyReceivedBeatRows(
      new Map([[SCENE, row([beat("a", "A"), beat("b", "B")], 5)]]),
    );

    expect(storeIds()).toEqual(["a"]);
    expect(getUnplacedBeatBasis(SCENE)?.version).toBe(4);
  });

  it("編集面に出ている場面（この窓で開いている場面）には、受けた行を反映しない", () => {
    hydrateWithA();
    useTabStore.setState({
      activeTabId: SCENE,
      tabs: [{ nodeId: SCENE, isPreview: false, contentType: "scene" }],
    });

    applyReceivedBeatRows(
      new Map([[SCENE, row([beat("a", "A"), beat("b", "B")], 5)]]),
    );
    useTabStore.setState({ activeTabId: null, tabs: [] });

    expect(storeIds()).toEqual(["a"]);
    expect(getUnplacedBeatBasis(SCENE)?.version).toBe(4);
  });
});

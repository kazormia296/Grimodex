import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addUnplacedBeatFromGrid,
  saveUnplacedBeatDraftFromGrid,
} from "./addUnplacedBeatFromGrid";
import { editUnplacedBeatFromGrid } from "./editUnplacedBeatFromGrid";
import { _resetGridBeatMutationQueueForTests } from "./gridBeatMutationQueue";
import { buildUnplacedBeatPreview } from "./unplacedBeatPreview";
import { useUnplacedBeatsStore } from "./unplacedBeatsStore";
import type { UnplacedBeat } from "./unplacedBeatsStore";
import { loadBeatOperationTarget } from "./loadBeatOperationTarget";
import { onSceneVersionHandoff } from "../sceneVersionHandoff";
import { loadSceneFull, saveSceneBeatsOnly } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";

const tree = vi.hoisted(() => ({ setNodePreview: vi.fn() }));

vi.mock("@/features/tree/api", () => ({
  loadSceneFull: vi.fn(),
  saveSceneBeatsOnly: vi.fn(),
}));

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    setState: vi.fn(),
    getState: () => ({ setNodePreview: tree.setNodePreview }),
  },
}));

// 書く直前の DB の読み（loadBeatOperationTarget）は、開いた時と同じ列（版 3）を返す模型にする。
vi.mock("./loadBeatOperationTarget", () => ({
  loadBeatOperationTarget: vi.fn(),
}));

const mockLoad = vi.mocked(loadSceneFull);
const mockSave = vi.mocked(saveSceneBeatsOnly);
const mockTarget = vi.mocked(loadBeatOperationTarget);
// 置き場は呼ぶたびに読み直す（取得時の snapshot を使わない）。
const store = () => useUnplacedBeatsStore.getState();

const beat = (id: string, text: string): UnplacedBeat => ({
  id,
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [{ type: "text", text }],
});

// 保存前の列。出典 mark・pov・collapsed まで比べられるように値を散らす。
const seed = (): UnplacedBeat[] => [
  {
    id: "b1",
    beatType: "free",
    pov: "A",
    collapsed: false,
    content: [
      {
        type: "text",
        text: "前",
        marks: [{ type: "authorship", attrs: { source: "ai" } }],
      },
    ],
  },
  { ...beat("b2", "元"), collapsed: true },
];

// 表示を作れない行。読込みではそのまま置き場に入る。
const broken = (content: unknown): UnplacedBeat => ({
  ...beat("bad", ""),
  content: content as UnplacedBeat["content"],
});

// 中央の受け手を模す。置き場が変わるたびにカードの表示を書く。
function subscribeCenter() {
  store().subscribe("s1", () => {
    const { unplacedBeatPreview, unplacedBeatIds } = buildUnplacedBeatPreview(
      store().getBeats("s1"),
    );
    useTreeStore
      .getState()
      .setNodePreview("s1", { unplaced: unplacedBeatPreview, unplacedBeatIds });
  });
}

beforeEach(() => {
  _resetGridBeatMutationQueueForTests();
  store().resetForProject();
  vi.clearAllMocks();
  mockLoad.mockReset();
  mockSave.mockReset();
  tree.setNodePreview.mockReset();
  mockLoad.mockImplementation(async () => ({
    content: "",
    unplacedBeatsDoc: JSON.stringify(seed()),
    projectId: "p",
    version: 3,
  }));
  mockSave.mockResolvedValue({
    unplacedBeatPreview: "preview",
    unplacedBeatIds: [],
    contentVersion: 4,
    contentUpdatedAt: "2026-01-01T00:00:00.000Z",
  });
  store().setBeats("s1", seed(), "load");
  mockTarget.mockImplementation(
    async () =>
      ({
        status: "loaded",
        projectId: "p",
        version: 3,
        content: "",
        beats: seed(),
        placedBeatIds: new Set<string>(),
        expectedTarget: {
          liveSceneFileBacked: false,
          sceneIncarnationId: "inc",
        },
      }) as unknown as Awaited<ReturnType<typeof loadBeatOperationTarget>>,
  );
});

afterEach(() => {
  store().resetForProject();
  _resetGridBeatMutationQueueForTests();
});

const paths = [
  { name: "追加", save: () => addUnplacedBeatFromGrid("s1", "Grid の追加") },
  {
    name: "書換え",
    save: () => editUnplacedBeatFromGrid("s1", "b2", "Grid", seed()[1]),
  },
  {
    name: "空文字の削除",
    save: () => editUnplacedBeatFromGrid("s1", "b2", "", seed()[1]),
  },
  {
    name: "追加欄の書換え",
    save: () => saveUnplacedBeatDraftFromGrid("s1", "b2", "Grid"),
  },
  {
    name: "追加欄の空文字の削除",
    save: () => saveUnplacedBeatDraftFromGrid("s1", "b2", ""),
  },
];

describe.each(paths)("保存の経路「$name」", ({ save }) => {
  const grows: [string, (extra: UnplacedBeat) => void][] = [
    ["追加（addBeat）で", (extra) => store().addBeat("s1", extra)],
    [
      "読込み（load）で",
      (extra) => store().setBeats("s1", [...seed(), extra], "load"),
    ],
  ];
  it.each(grows)(
    "保存の間に%s行が増えると、失敗後は保存前の列の後ろに増えた行が残り、保存の例外はそのまま届く",
    async (_label, grow) => {
      const extra = beat("x1", "待つ間の文");
      const error = new Error("disk full");
      mockSave.mockImplementationOnce(async () => {
        grow(extra);
        throw error;
      });
      const received = vi.fn();
      const unsubscribe = onSceneVersionHandoff("s1", received);
      try {
        await expect(save()).rejects.toBe(error);
      } finally {
        unsubscribe();
      }
      expect(received).not.toHaveBeenCalled();
      expect(store().getBeats("s1")).toEqual([...seed(), extra]);
    },
  );
});

describe("保存の間の変化", () => {
  it("読込みが別の行だけを変えた時は、失敗後に仮表示した行だけを戻す", async () => {
    const changed = beat("b1", "読込みで変わった");
    const shown = { ...beat("b2", "Grid"), collapsed: true };
    const error = new Error("disk full");
    mockSave.mockImplementationOnce(async () => {
      expect(store().getBeats("s1")[1]).toEqual(shown);
      store().setBeats("s1", [changed, shown], "load");
      throw error;
    });
    await expect(
      editUnplacedBeatFromGrid("s1", "b2", "Grid", seed()[1]),
    ).rejects.toBe(error);
    expect(store().getBeats("s1")).toEqual([changed, seed()[1]]);
  });

  it("読込みが仮表示した行を消し、別の行を変えた時は、失敗後も読込みの列を残す", async () => {
    const loaded = [beat("b1", "読込みで変わった")];
    const error = new Error("disk full");
    mockSave.mockImplementationOnce(async () => {
      store().setBeats("s1", loaded, "load");
      throw error;
    });
    await expect(
      editUnplacedBeatFromGrid("s1", "b2", "Grid", seed()[1]),
    ).rejects.toBe(error);
    expect(store().getBeats("s1")).toEqual(loaded);
  });

  it("追加した行が別の値に変わった時は、失敗後もその行を消さない", async () => {
    const loaded = [...seed(), beat("new", "別の値")];
    const error = new Error("disk full");
    mockSave.mockImplementationOnce(async () => {
      store().setBeats("s1", loaded, "load");
      throw error;
    });
    await expect(
      saveUnplacedBeatDraftFromGrid("s1", "new", "Grid"),
    ).rejects.toBe(error);
    expect(store().getBeats("s1")).toEqual(loaded);
  });

  it.each([
    ["編集した行を変えた", "Grid"],
    ["削除した番号の行を戻した", ""],
  ])("読込みが%s時は、失敗後も同じ番号の行を戻さない", async (_, text) => {
    const loaded = [beat("b2", "読込みの値"), seed()[0]];
    const error = new Error("disk full");
    mockSave.mockImplementationOnce(async () => {
      store().setBeats("s1", loaded, "load");
      throw error;
    });
    await expect(
      editUnplacedBeatFromGrid("s1", "b2", text, seed()[1]),
    ).rejects.toBe(error);
    expect(store().getBeats("s1")).toEqual(loaded);
  });

  it("保存の間に置き場を消すと（作品の切替）、失敗後も場面のキーは戻らない", async () => {
    const error = new Error("disk full");
    mockSave.mockImplementationOnce(async () => {
      store().resetForProject();
      throw error;
    });
    await expect(
      editUnplacedBeatFromGrid("s1", "b2", "Grid", seed()[1]),
    ).rejects.toBe(error);
    expect(store().sceneBeats).not.toHaveProperty("s1");
  });
});

describe("表示を作れない行", () => {
  it.each([
    ["null の要素", [null]],
    ["文字列", "壊れた"],
  ])(
    "content が %s の行も置き場に残り、表示は作れる行の分で、保存の例外はそのまま届く",
    async (_label, content) => {
      const bad = broken(content);
      expect(() => buildUnplacedBeatPreview([bad])).not.toThrow();
      subscribeCenter();
      store().setBeats("s1", seed());
      const error = new Error("disk full");
      let landed: UnplacedBeat[] = [];
      mockSave.mockImplementationOnce(async () => {
        store().setBeats("s1", [...seed(), bad], "load");
        landed = store().getBeats("s1");
        throw error;
      });
      await expect(
        editUnplacedBeatFromGrid("s1", "b2", "Grid", seed()[1]),
      ).rejects.toBe(error);
      // 読込みでは直されず、そのまま置き場に入っていた。
      expect(landed).toEqual([...seed(), bad]);
      expect(store().getBeats("s1")).toEqual(landed);
      const want = buildUnplacedBeatPreview(landed);
      expect(want).toEqual(buildUnplacedBeatPreview(seed()));
      expect(tree.setNodePreview).toHaveBeenLastCalledWith("s1", {
        unplaced: want.unplacedBeatPreview,
        unplacedBeatIds: want.unplacedBeatIds,
      });
    },
  );

  it("正常な行と表示を作れない行が両方増えた時は、両方残り、表示は正常な行の分", async () => {
    const good = beat("x1", "正常な文");
    const bad = broken([null]);
    const loaded = [...seed(), good, bad];
    expect(() => buildUnplacedBeatPreview(loaded)).not.toThrow();
    subscribeCenter();
    store().setBeats("s1", seed());
    const error = new Error("disk full");
    mockSave.mockImplementationOnce(async () => {
      store().setBeats("s1", loaded, "load");
      throw error;
    });
    await expect(
      editUnplacedBeatFromGrid("s1", "b2", "Grid", seed()[1]),
    ).rejects.toBe(error);
    expect(store().getBeats("s1")).toEqual(loaded);
    const want = buildUnplacedBeatPreview(loaded);
    expect(want).toEqual(buildUnplacedBeatPreview([...seed(), good]));
    expect(tree.setNodePreview).toHaveBeenLastCalledWith("s1", {
      unplaced: want.unplacedBeatPreview,
      unplacedBeatIds: want.unplacedBeatIds,
    });
  });
});

describe("content が無い行（本文から外した空のビート）", () => {
  it.each([
    ["null", null],
    ["undefined", undefined],
  ])(
    "content が %s の行が増えて保存が失敗しても、保存の例外はそのまま届き、置き場は保存前の列＋その行、表示は保存前の列の表示",
    async (_label, content) => {
      const empty = { ...beat("e1", ""), content } as unknown as UnplacedBeat;
      // 前提：この行は表示を作るときに投げない（空の行として読み飛ばされる）。
      expect(() => buildUnplacedBeatPreview([empty])).not.toThrow();
      subscribeCenter();
      store().setBeats("s1", seed());
      const error = new Error("disk full");
      mockSave.mockImplementationOnce(async () => {
        store().setBeats("s1", [...seed(), empty], "load");
        throw error;
      });
      await expect(
        editUnplacedBeatFromGrid("s1", "b2", "Grid", seed()[1]),
      ).rejects.toBe(error);
      expect(store().getBeats("s1")).toEqual([...seed(), empty]);
      const want = buildUnplacedBeatPreview(seed());
      expect(tree.setNodePreview).toHaveBeenLastCalledWith("s1", {
        unplaced: want.unplacedBeatPreview,
        unplacedBeatIds: want.unplacedBeatIds,
      });
    },
  );
});

describe("追加欄の再保存で同じ番号が 2 件", () => {
  const dupRows = (): UnplacedBeat[] => [
    beat("dup", "一つ目"),
    beat("dup", "二つ目"),
  ];

  it.each([
    ["書換え", "Grid"],
    ["空文字の削除", ""],
  ])("%sは変更の前に拒否し、保存を呼ばない", async (_label, text) => {
    store().setBeats("s1", dupRows(), "load");
    await expect(
      saveUnplacedBeatDraftFromGrid("s1", "dup", text),
    ).rejects.toThrow("Grid Beat edit target is unavailable: dup");
    expect(store().getBeats("s1")).toEqual(dupRows());
    expect(mockSave).not.toHaveBeenCalled();
  });
});

describe("保存が成功する時", () => {
  it("保存が成功した時は戻さず、版の引き継ぎをする", async () => {
    // 版の引き継ぎは、置き場が保存の書いた内容と同じ時だけ行われる。保存の間は何も足さない。
    const received = vi.fn();
    const unsubscribe = onSceneVersionHandoff("s1", received);
    try {
      await editUnplacedBeatFromGrid("s1", "b2", "Grid", seed()[1]);
    } finally {
      unsubscribe();
    }
    const [first, second] = seed();
    expect(store().getBeats("s1")).toEqual([
      first,
      { ...second, content: [{ type: "text", text: "Grid" }] },
    ]);
    expect(received).toHaveBeenCalledOnce();
  });
});

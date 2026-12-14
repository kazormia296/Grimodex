import { describe, it, expect, vi, beforeEach } from "vitest";
import { useUnplacedBeatsStore } from "./unplacedBeatsStore";
import type { UnplacedBeat } from "./unplacedBeatsStore";

vi.mock("@/features/tree/api", () => ({
  loadSceneFull: vi.fn(),
  saveSceneBeatsOnly: vi
    .fn()
    .mockResolvedValue({ unplacedBeatPreview: "preview" }),
}));

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    setState: vi.fn(),
    getState: vi.fn(() => ({ setNodePreview: vi.fn() })),
  },
}));

import { loadSceneFull, saveSceneBeatsOnly } from "@/features/tree/api";
import {
  beatToPlainText,
  editUnplacedBeatFromGrid,
  loadBeatTextById,
} from "./editUnplacedBeatFromGrid";
import { _resetGridBeatMutationQueueForTests } from "./gridBeatMutationQueue";
import { onSceneVersionHandoff } from "../sceneVersionHandoff";

const mockLoadSceneFull = vi.mocked(loadSceneFull);
const mockSaveSceneBeatsOnly = vi.mocked(saveSceneBeatsOnly);

function makeBeat(
  id: string,
  content: { type?: string; text?: string }[],
): UnplacedBeat {
  return {
    id,
    beatType: "free",
    pov: null,
    collapsed: false,
    content,
  };
}

beforeEach(() => {
  _resetGridBeatMutationQueueForTests();
  useUnplacedBeatsStore.setState({ sceneBeats: {} });
  vi.clearAllMocks();
  mockLoadSceneFull.mockResolvedValue({
    content: "",
    unplacedBeatsDoc: "[]",
    projectId: "project-1",
    version: 0,
  });
  mockSaveSceneBeatsOnly.mockResolvedValue({
    unplacedBeatPreview: "preview",
    contentVersion: 1,
    contentUpdatedAt: "2026-01-01T00:00:00.000Z",
  });
});

describe("beatToPlainText", () => {
  it("複数テキストノードを連結する", () => {
    const beat = makeBeat("b1", [
      { type: "text", text: "Hello " },
      { type: "text", text: "world" },
    ]);
    expect(beatToPlainText(beat)).toBe("Hello world");
  });

  it("text 以外のノードは空文字として扱う", () => {
    const beat = makeBeat("b1", [
      { type: "text", text: "head" },
      { type: "hardBreak" },
      { type: "text", text: "tail" },
    ]);
    expect(beatToPlainText(beat)).toBe("headtail");
  });
});

describe("loadBeatTextById", () => {
  it("ストアが空のとき DB から hydrate して番号で解決する", async () => {
    const beats = [
      makeBeat("b2", [{ type: "text", text: "other" }]),
      makeBeat("b1", [{ type: "text", text: "first" }]),
    ];
    mockLoadSceneFull.mockResolvedValue({
      content: "",
      unplacedBeatsDoc: JSON.stringify(beats),
      projectId: "project-1",
      version: 0,
    });

    const result = await loadBeatTextById("s1", "b1");
    expect(result).toEqual({ id: "b1", text: "first", hasRuby: false });
  });

  it("番号の指す先がなければ null", async () => {
    useUnplacedBeatsStore
      .getState()
      .setBeats(
        "s1",
        [makeBeat("b1", [{ type: "text", text: "only" }])],
        "load",
      );
    expect(await loadBeatTextById("s1", "missing")).toBeNull();
  });
});

describe.each([
  ["書換え", "Grid"],
  ["空文字の削除", ""],
])("Grid の%s失敗", (_, text) => {
  const store = useUnplacedBeatsStore.getState();
  const beat = (id: string, value: string) =>
    makeBeat(id, [{ type: "text", text: value }]);
  const original = [beat("b1", "前"), beat("b2", "元"), beat("b3", "後")];

  const received = vi.fn();
  beforeEach(() => onSceneVersionHandoff("s1", received));

  async function failSave(duringSave?: () => void) {
    store.setBeats("s1", original, "load");
    let rejectSave!: (error: Error) => void;
    const pending = new Promise<never>((_, reject) => {
      rejectSave = reject;
    });
    mockSaveSceneBeatsOnly.mockReturnValueOnce(pending);
    const saving = editUnplacedBeatFromGrid("s1", "b2", text);
    await vi.waitFor(() =>
      expect(mockSaveSceneBeatsOnly).toHaveBeenCalledOnce(),
    );
    try {
      expect(store.getBeats("s1").map(beatToPlainText)).toEqual(
        text ? ["前", "Grid", "後"] : ["前", "後"],
      );
      duringSave?.();
    } finally {
      const error = new Error("disk full");
      rejectSave(error);
      await expect(saving).rejects.toBe(error);
    }
    expect(received).not.toHaveBeenCalled();
  }

  it("読込み後の内容と順序を残す", async () => {
    const loaded = [
      beat("b3", "後"),
      beat("external", "外部"),
      beat("b2", "読込後"),
      beat("b1", "前"),
    ];
    await failSave(() => store.setBeats("s1", loaded, "load"));
    expect(store.getBeats("s1")).toEqual(loaded);
  });

  it("別の追加を残して Grid の分だけ戻す", async () => {
    const other = beat("other", "別の追加");
    await failSave(() => store.addBeat("s1", other));
    expect(store.getBeats("s1")).toEqual([...original, other]);
    expect(store.getBeats("s1")[1]).toBe(original[1]);
  });

  it("競合がなければ元の列の真ん中に戻す", async () => {
    await failSave();
    expect(store.getBeats("s1")).toEqual(original);
    expect(store.getBeats("s1")[1]).toBe(original[1]);
  });

  if (text) {
    it("同じ番号への別の編集を残す", async () => {
      const edited = beat("b2", "別の編集");
      await failSave(() =>
        store.updateBeat("s1", "b2", { content: edited.content }),
      );
      expect(store.getBeats("s1")).toEqual([original[0], edited, original[2]]);
    });
  }
});

describe("editUnplacedBeatFromGrid", () => {
  it("既存 beat の content を新しい text 1 ノードに置き換える", async () => {
    const beats = [makeBeat("b1", [{ type: "text", text: "old" }])];
    useUnplacedBeatsStore.getState().setBeats("s1", beats, "load");

    await editUnplacedBeatFromGrid("s1", "b1", "new text");

    const saved = JSON.parse(
      mockSaveSceneBeatsOnly.mock.calls[0][1].unplacedBeatsDoc,
    ) as UnplacedBeat[];
    expect(saved).toHaveLength(1);
    expect(saved[0].content).toEqual([{ type: "text", text: "new text" }]);
  });

  it("空テキストで commit すると beat を削除する", async () => {
    const beats = [
      makeBeat("b1", [{ type: "text", text: "keep" }]),
      makeBeat("b2", [{ type: "text", text: "delete me" }]),
    ];
    useUnplacedBeatsStore.getState().setBeats("s1", beats, "load");

    await editUnplacedBeatFromGrid("s1", "b2", "   ");

    const saved = JSON.parse(
      mockSaveSceneBeatsOnly.mock.calls[0][1].unplacedBeatsDoc,
    ) as UnplacedBeat[];
    expect(saved).toHaveLength(1);
    expect(saved[0].id).toBe("b1");
  });

  it("対象 beat が見つからないなら stale draft として拒否する", async () => {
    useUnplacedBeatsStore
      .getState()
      .setBeats("s1", [makeBeat("b1", [{ type: "text", text: "x" }])], "load");

    await expect(
      editUnplacedBeatFromGrid("s1", "missing", "noop"),
    ).rejects.toThrow("Grid Beat edit target is unavailable: missing");

    expect(mockSaveSceneBeatsOnly).not.toHaveBeenCalled();
  });

  it("DB 書き込み失敗時はストアを元に戻す", async () => {
    const beats = [makeBeat("b1", [{ type: "text", text: "original" }])];
    useUnplacedBeatsStore.getState().setBeats("s1", beats, "load");
    mockSaveSceneBeatsOnly.mockRejectedValueOnce(new Error("disk full"));

    await expect(
      editUnplacedBeatFromGrid("s1", "b1", "edited"),
    ).rejects.toThrow("disk full");

    const restored = useUnplacedBeatsStore.getState().getBeats("s1");
    expect(restored[0].content).toEqual([{ type: "text", text: "original" }]);
  });

  it("同一シーンの先行失敗を rollback してから後続の最新編集を保存する", async () => {
    let rejectFirst!: (reason?: unknown) => void;
    const firstSave = new Promise<never>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const beats = [makeBeat("b1", [{ type: "text", text: "original" }])];
    useUnplacedBeatsStore.getState().setBeats("s1", beats, "load");
    mockSaveSceneBeatsOnly
      .mockImplementationOnce(() => firstSave)
      .mockResolvedValueOnce({
        unplacedBeatPreview: "latest preview",
        contentVersion: 1,
        contentUpdatedAt: "2026-01-01T00:00:00.000Z",
      });

    const firstMutation = editUnplacedBeatFromGrid("s1", "b1", "first");
    const firstFailure = expect(firstMutation).rejects.toThrow("disk full");
    await vi.waitFor(() => {
      expect(mockSaveSceneBeatsOnly).toHaveBeenCalledOnce();
    });

    const secondMutation = editUnplacedBeatFromGrid("s1", "b1", "latest");
    await Promise.resolve();
    expect(mockSaveSceneBeatsOnly).toHaveBeenCalledOnce();

    rejectFirst(new Error("disk full"));
    await firstFailure;
    await secondMutation;

    expect(mockSaveSceneBeatsOnly).toHaveBeenCalledTimes(2);
    const firstDoc = JSON.parse(
      mockSaveSceneBeatsOnly.mock.calls[0][1].unplacedBeatsDoc,
    ) as UnplacedBeat[];
    const secondDoc = JSON.parse(
      mockSaveSceneBeatsOnly.mock.calls[1][1].unplacedBeatsDoc,
    ) as UnplacedBeat[];
    expect(firstDoc[0].content).toEqual([{ type: "text", text: "first" }]);
    expect(secondDoc[0].content).toEqual([{ type: "text", text: "latest" }]);
    expect(useUnplacedBeatsStore.getState().getBeats("s1")[0].content).toEqual([
      { type: "text", text: "latest" },
    ]);
  });
});

describe("ルビを含むビートは Grid で編集させない（問 105）", () => {
  const ruby = {
    type: "ruby",
    attrs: { base: "漢字", annotation: "かんじ" },
  };
  const stored = (content: UnplacedBeat["content"]) =>
    mockLoadSceneFull.mockResolvedValue({
      content: "",
      unplacedBeatsDoc: JSON.stringify([makeBeat("b1", content)]),
      projectId: "project-1",
      version: 0,
    });

  // 一覧は文字の無いビートを出さないので、どの形にも文字を入れる。
  it.each([
    ["ルビがある", [{ type: "text", text: "前" }, ruby], true],
    [
      "以前の欄の箇条書きの中のルビ",
      [
        { type: "listItem", content: [ruby] },
        { type: "text", text: "後" },
      ],
      true,
    ],
    ["ルビが無い", [{ type: "text", text: "前" }], false],
  ])("読み込みは%sかどうかを返す", async (_name, content, hasRuby) => {
    stored(content);

    await expect(loadBeatTextById("s1", "b1")).resolves.toMatchObject({
      hasRuby,
    });
  });

  it("一覧が飛ばす文字の無いビートの後でも同じ番号を開く", async () => {
    mockLoadSceneFull.mockResolvedValue({
      content: "",
      unplacedBeatsDoc: JSON.stringify([
        makeBeat("ruby-only", [ruby]),
        makeBeat("empty", []),
        makeBeat("b", [{ type: "text", text: "次の行" }]),
      ]),
      projectId: "project-1",
      version: 0,
    });

    await expect(loadBeatTextById("s1", "b")).resolves.toMatchObject({
      id: "b",
      hasRuby: false,
    });
  });

  it.each(["直した文", ""])(
    "ルビを含むビートの書き換え「%s」は書かずに拒む",
    async (next) => {
      stored([{ type: "text", text: "前" }, ruby]);

      await expect(
        editUnplacedBeatFromGrid("s1", "b1", next),
      ).rejects.toThrow();

      expect(mockSaveSceneBeatsOnly).not.toHaveBeenCalled();
    },
  );
});

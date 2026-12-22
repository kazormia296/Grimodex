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

// 書く直前の DB の読み（loadBeatOperationTarget）も、下の DB の一行を読む模型にする。
vi.mock("./loadBeatOperationTarget", () => ({
  loadBeatOperationTarget: vi.fn(),
}));

import { loadSceneFull, saveSceneBeatsOnly } from "@/features/tree/api";
import {
  beatToPlainText,
  editUnplacedBeatFromGrid,
  loadBeatTextById,
} from "./editUnplacedBeatFromGrid";
import { loadBeatOperationTarget } from "./loadBeatOperationTarget";
import { _resetGridBeatMutationQueueForTests } from "./gridBeatMutationQueue";
import { clearAllUnplacedBeatBases } from "./unplacedBeatBasis";

const mockLoadSceneFull = vi.mocked(loadSceneFull);
const mockSaveSceneBeatsOnly = vi.mocked(saveSceneBeatsOnly);
const mockLoadBeatOperationTarget = vi.mocked(loadBeatOperationTarget);

// この試験の DB の一行。loadSceneFull と loadBeatOperationTarget が同じ値を読む。
let sceneDoc = { unplacedBeatsDoc: "[]", version: 0 };

function setSceneDoc(doc: string | unknown[], version = 0): void {
  const unplacedBeatsDoc = typeof doc === "string" ? doc : JSON.stringify(doc);
  sceneDoc = { unplacedBeatsDoc, version };
  mockLoadSceneFull.mockResolvedValue({
    content: "",
    unplacedBeatsDoc,
    projectId: "project-1",
    version,
  });
}

/** 開いた時の状態（置き場と DB が同じ列）を作る。 */
function openScene(beats: UnplacedBeat[]): void {
  setSceneDoc(beats);
  useUnplacedBeatsStore.getState().setBeats("s1", beats, "load");
}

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
  // 前の試験の基点と、未消費の応答の指定を残さない。
  mockSaveSceneBeatsOnly.mockReset();
  clearAllUnplacedBeatBases();
  setSceneDoc("[]");
  mockLoadBeatOperationTarget.mockImplementation(async () => {
    // 壊れた要素（null や非オブジェクト）は、読込みと同じく飛ばす。
    const parsed = JSON.parse(sceneDoc.unplacedBeatsDoc) as unknown[];
    return {
      status: "loaded",
      projectId: "project-1",
      version: sceneDoc.version,
      content: "",
      beats: parsed.filter((beat) => beat != null && typeof beat === "object"),
      placedBeatIds: new Set<string>(),
      expectedTarget: {
        liveSceneFileBacked: false,
        sceneIncarnationId: "incarnation",
      },
    } as unknown as Awaited<ReturnType<typeof loadBeatOperationTarget>>;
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
    setSceneDoc(beats);

    const result = await loadBeatTextById("s1", "b1");
    expect(result).toEqual({
      id: "b1",
      text: "first",
      hasRuby: false,
      before: makeBeat("b1", [{ type: "text", text: "first" }]),
    });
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

describe("editUnplacedBeatFromGrid", () => {
  it("既存 beat の content を新しい text 1 ノードに置き換える", async () => {
    const beats = [makeBeat("b1", [{ type: "text", text: "old" }])];
    openScene(beats);

    await editUnplacedBeatFromGrid("s1", "b1", "new text", beats[0]);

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
    openScene(beats);

    await editUnplacedBeatFromGrid("s1", "b2", "   ", beats[1]);

    const saved = JSON.parse(
      mockSaveSceneBeatsOnly.mock.calls[0][1].unplacedBeatsDoc,
    ) as UnplacedBeat[];
    expect(saved).toHaveLength(1);
    expect(saved[0].id).toBe("b1");
  });

  it("対象 beat が見つからないなら stale draft として拒否する", async () => {
    const beats = [makeBeat("b1", [{ type: "text", text: "x" }])];
    openScene(beats);

    await expect(
      editUnplacedBeatFromGrid(
        "s1",
        "missing",
        "noop",
        makeBeat("missing", [{ type: "text", text: "noop" }]),
      ),
    ).rejects.toThrow("Grid Beat edit target is unavailable: missing");

    expect(mockSaveSceneBeatsOnly).not.toHaveBeenCalled();
  });

  it("DB 書き込み失敗時はストアを元に戻す", async () => {
    const beats = [makeBeat("b1", [{ type: "text", text: "original" }])];
    openScene(beats);
    mockSaveSceneBeatsOnly.mockRejectedValueOnce(new Error("disk full"));

    await expect(
      editUnplacedBeatFromGrid("s1", "b1", "edited", beats[0]),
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
    openScene(beats);
    mockSaveSceneBeatsOnly
      .mockImplementationOnce(() => firstSave)
      .mockResolvedValueOnce({
        unplacedBeatPreview: "latest preview",
        contentVersion: 1,
        contentUpdatedAt: "2026-01-01T00:00:00.000Z",
      });

    const firstMutation = editUnplacedBeatFromGrid(
      "s1",
      "b1",
      "first",
      beats[0],
    );
    const firstFailure = expect(firstMutation).rejects.toThrow("disk full");
    await vi.waitFor(() => {
      expect(mockSaveSceneBeatsOnly).toHaveBeenCalledOnce();
    });

    const secondMutation = editUnplacedBeatFromGrid(
      "s1",
      "b1",
      "latest",
      beats[0],
    );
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
    setSceneDoc([makeBeat("b1", content)]);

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
    stored(content as UnplacedBeat["content"]);

    await expect(loadBeatTextById("s1", "b1")).resolves.toMatchObject({
      hasRuby,
    });
  });

  it("一覧が飛ばす文字の無いビートの後でも同じ番号を開く", async () => {
    setSceneDoc([
      makeBeat("ruby-only", [ruby]),
      makeBeat("empty", []),
      makeBeat("b", [{ type: "text", text: "次の行" }]),
    ]);

    await expect(loadBeatTextById("s1", "b")).resolves.toMatchObject({
      id: "b",
      hasRuby: false,
    });
  });

  it.each(["直した文", ""])(
    "ルビを含むビートの書き換え「%s」は書かずに拒む",
    async (next) => {
      const content: UnplacedBeat["content"] = [
        { type: "text", text: "前" },
        ruby,
      ];
      stored(content);

      await expect(
        editUnplacedBeatFromGrid("s1", "b1", next, makeBeat("b1", content)),
      ).rejects.toThrow();

      expect(mockSaveSceneBeatsOnly).not.toHaveBeenCalled();
    },
  );
});

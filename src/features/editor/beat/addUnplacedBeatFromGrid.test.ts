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
  addUnplacedBeatFromGrid,
  GridBeatWriteRejected,
  prepareUnplacedBeatsForGrid,
} from "./addUnplacedBeatFromGrid";
import { loadBeatOperationTarget } from "./loadBeatOperationTarget";
import { onSceneVersionHandoff } from "../sceneVersionHandoff";
import { _resetGridBeatMutationQueueForTests } from "./gridBeatMutationQueue";
import { keepBeatsThroughLoad, setLoadedBeats } from "./unplacedBeatLoad";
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

function makeExistingBeat(id: string, text: string): UnplacedBeat {
  return {
    id,
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [{ type: "text", text }],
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

describe("addUnplacedBeatFromGrid", () => {
  it("空テキストは何もしない", async () => {
    await addUnplacedBeatFromGrid("s1", "   ");
    expect(mockSaveSceneBeatsOnly).not.toHaveBeenCalled();
  });

  it("ストアが空のとき DB から既存 beat を hydrate してから追加する（データ消失防止）", async () => {
    const existingBeats = [makeExistingBeat("b-old", "古いBeat")];
    setSceneDoc(existingBeats);

    await addUnplacedBeatFromGrid("s1", "新しいBeat");

    const savedDoc = JSON.parse(
      mockSaveSceneBeatsOnly.mock.calls[0][1].unplacedBeatsDoc,
    ) as UnplacedBeat[];
    expect(savedDoc).toHaveLength(2);
    expect(savedDoc[0].id).toBe("b-old");
    expect(savedDoc[1].content[0]).toMatchObject({
      type: "text",
      text: "新しいBeat",
    });
  });

  it("ストアに既存 beat があるときも最新の OCC revision を読む", async () => {
    const existing = makeExistingBeat("b-existing", "既存");
    setSceneDoc([existing], 3);
    await prepareUnplacedBeatsForGrid("s1");
    // 開いた後に別の窓が行を足し、版が進む。この窓の置き場は古いまま。
    setSceneDoc([existing, makeExistingBeat("b-other", "別窓")], 4);

    await addUnplacedBeatFromGrid("s1", "追加Beat");

    expect(mockSaveSceneBeatsOnly).toHaveBeenCalledOnce();
    expect(mockSaveSceneBeatsOnly.mock.calls[0][1].baseVersion).toBe(4);
    const savedDoc = JSON.parse(
      mockSaveSceneBeatsOnly.mock.calls[0][1].unplacedBeatsDoc,
    ) as UnplacedBeat[];
    expect(savedDoc.map((beat) => beat.id)).toEqual([
      "b-existing",
      "b-other",
      expect.any(String),
    ]);
    expect(savedDoc[2].content[0]).toMatchObject({
      type: "text",
      text: "追加Beat",
    });
  });

  it("DB の unplacedBeatsDoc が空配列の場合に新規追加だけ保存する", async () => {
    setSceneDoc("[]");

    await addUnplacedBeatFromGrid("s1", "初beat");

    const savedDoc = JSON.parse(
      mockSaveSceneBeatsOnly.mock.calls[0][1].unplacedBeatsDoc,
    ) as UnplacedBeat[];
    expect(savedDoc).toHaveLength(1);
    expect(savedDoc[0].content[0]).toMatchObject({
      type: "text",
      text: "初beat",
    });
  });

  it("DB が壊れた JSON を返したら保存せず、既存Beat上書きを拒否する", async () => {
    setSceneDoc("invalid-json");

    await expect(addUnplacedBeatFromGrid("s1", "beat")).rejects.toThrow();
    expect(mockSaveSceneBeatsOnly).not.toHaveBeenCalled();
  });

  it("DB の空配列も hydrated として保持し、strict commit時の再読込を不要にする", async () => {
    setSceneDoc("[]");

    await addUnplacedBeatFromGrid("s1", "first");
    await addUnplacedBeatFromGrid("s1", "second");

    expect(mockLoadSceneFull).toHaveBeenCalledTimes(2);
  });

  it("追加後に saveSceneBeatsOnly を呼ぶ", async () => {
    setSceneDoc("[]");

    await addUnplacedBeatFromGrid("s1", "テスト");

    expect(mockSaveSceneBeatsOnly).toHaveBeenCalledOnce();
    expect(mockSaveSceneBeatsOnly.mock.calls[0][0]).toBe("s1");
  });

  it("DB 書き込み失敗時はストアを元に戻して例外を伝播する", async () => {
    const existing = [makeExistingBeat("b-existing", "既存")];
    setSceneDoc(existing);
    useUnplacedBeatsStore.getState().setBeats("s1", existing, "load");
    mockSaveSceneBeatsOnly.mockRejectedValueOnce(new Error("disk full"));

    await expect(addUnplacedBeatFromGrid("s1", "失敗するbeat")).rejects.toThrow(
      "disk full",
    );

    const beats = useUnplacedBeatsStore.getState().getBeats("s1");
    expect(beats).toHaveLength(1);
    expect(beats[0].id).toBe("b-existing");
  });

  it("拒まれた書込みは GridBeatWriteRejected になり、理由を reason で取れる（文言は従来どおり）", async () => {
    mockLoadBeatOperationTarget.mockResolvedValueOnce({
      status: "rejected",
      reason: "missing-binding",
    } as unknown as Awaited<ReturnType<typeof loadBeatOperationTarget>>);

    const error = await addUnplacedBeatFromGrid("s1", "拒まれる").then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(GridBeatWriteRejected);
    expect((error as GridBeatWriteRejected).reason).toBe("missing-binding");
    expect((error as Error).message).toBe(
      "Grid Beat write is rejected: missing-binding",
    );
  });

  it("DB 書き込み失敗時は版引継ぎを通知しない", async () => {
    mockSaveSceneBeatsOnly.mockRejectedValueOnce(new Error("disk full"));
    const received = vi.fn();
    const unsubscribe = onSceneVersionHandoff("s1", received);
    await expect(addUnplacedBeatFromGrid("s1", "失敗するbeat")).rejects.toThrow(
      "disk full",
    );
    unsubscribe();
    expect(received).not.toHaveBeenCalled();
  });

  it("保存の照合で拒まれたら、理由 target-changed の拒否になり、原因を cause で残す（行は戻る）", async () => {
    const existing = [makeExistingBeat("b-existing", "既存")];
    setSceneDoc(existing);
    useUnplacedBeatsStore.getState().setBeats("s1", existing, "load");
    const versionMismatch = new Error(
      "TREE_NODE_VERSION_MISMATCH: node 's1' version conflict; invalid scene beats target",
    );
    mockSaveSceneBeatsOnly.mockRejectedValueOnce(versionMismatch);

    const error: unknown = await addUnplacedBeatFromGrid(
      "s1",
      "拒まれるbeat",
    ).then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(GridBeatWriteRejected);
    expect((error as GridBeatWriteRejected).reason).toBe("target-changed");
    expect((error as { cause?: unknown }).cause).toBe(versionMismatch);
    expect(
      useUnplacedBeatsStore
        .getState()
        .getBeats("s1")
        .map((beat) => beat.id),
    ).toEqual(["b-existing"]);
  });
});

describe("Grid の初期読込みで壊れた行（null の要素）を飛ばして開く", () => {
  function mockBrokenDoc() {
    setSceneDoc([
      makeExistingBeat("b-1", "一つ目"),
      null,
      makeExistingBeat("b-2", "二つ目"),
    ]);
  }

  it("未読込みの場面を開くと、null の要素を置き場に入れない", async () => {
    mockBrokenDoc();

    await prepareUnplacedBeatsForGrid("s1");

    expect(useUnplacedBeatsStore.getState().getBeats("s1")).toEqual([
      makeExistingBeat("b-1", "一つ目"),
      makeExistingBeat("b-2", "二つ目"),
    ]);
  });

  it("開いた場面に Grid から追加しても例外にならず、追加分は後ろに付く", async () => {
    mockBrokenDoc();
    await prepareUnplacedBeatsForGrid("s1");

    await addUnplacedBeatFromGrid("s1", "追加Beat");

    const savedDoc = JSON.parse(
      mockSaveSceneBeatsOnly.mock.calls[0][1].unplacedBeatsDoc,
    ) as UnplacedBeat[];
    expect(savedDoc).toHaveLength(3);
    expect(savedDoc[0].id).toBe("b-1");
    expect(savedDoc[1].id).toBe("b-2");
    expect(savedDoc[2].content[0]).toMatchObject({
      type: "text",
      text: "追加Beat",
    });
  });

  it("開いた場面の後の読込みは、読込み中に増えた分を後ろに残して例外にしない", async () => {
    mockBrokenDoc();
    await prepareUnplacedBeatsForGrid("s1");
    const added = makeExistingBeat("b-new", "読込み中の生成");
    useUnplacedBeatsStore.getState().addBeat("s1", added);
    const release = keepBeatsThroughLoad([added]);
    try {
      expect(() =>
        setLoadedBeats("s1", [
          makeExistingBeat("b-1", "読込んだ一つ目"),
          makeExistingBeat("b-2", "二つ目"),
        ]),
      ).not.toThrow();
      expect(useUnplacedBeatsStore.getState().getBeats("s1")).toEqual([
        makeExistingBeat("b-1", "読込んだ一つ目"),
        makeExistingBeat("b-2", "二つ目"),
        added,
      ]);
    } finally {
      release();
    }
  });
});

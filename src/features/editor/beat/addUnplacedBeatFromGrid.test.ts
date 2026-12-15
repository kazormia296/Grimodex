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
  addUnplacedBeatFromGrid,
  prepareUnplacedBeatsForGrid,
} from "./addUnplacedBeatFromGrid";
import { onSceneVersionHandoff } from "../sceneVersionHandoff";
import { _resetGridBeatMutationQueueForTests } from "./gridBeatMutationQueue";
import { keepBeatsThroughLoad, setLoadedBeats } from "./unplacedBeatLoad";

const mockLoadSceneFull = vi.mocked(loadSceneFull);
const mockSaveSceneBeatsOnly = vi.mocked(saveSceneBeatsOnly);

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

describe("addUnplacedBeatFromGrid", () => {
  it("空テキストは何もしない", async () => {
    await addUnplacedBeatFromGrid("s1", "   ");
    expect(mockSaveSceneBeatsOnly).not.toHaveBeenCalled();
  });

  it("ストアが空のとき DB から既存 beat を hydrate してから追加する（データ消失防止）", async () => {
    const existingBeats = [makeExistingBeat("b-old", "古いBeat")];
    mockLoadSceneFull.mockResolvedValue({
      content: "",
      unplacedBeatsDoc: JSON.stringify(existingBeats),
      projectId: "project-1",
      version: 0,
    });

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
    const existing = [makeExistingBeat("b-existing", "既存")];
    useUnplacedBeatsStore.getState().setBeats("s1", existing, "load");

    await addUnplacedBeatFromGrid("s1", "追加Beat");

    expect(mockLoadSceneFull).toHaveBeenCalledOnce();

    const savedDoc = JSON.parse(
      mockSaveSceneBeatsOnly.mock.calls[0][1].unplacedBeatsDoc,
    ) as UnplacedBeat[];
    expect(savedDoc).toHaveLength(2);
  });

  it("DB の unplacedBeatsDoc が空配列の場合に新規追加だけ保存する", async () => {
    mockLoadSceneFull.mockResolvedValue({
      content: "",
      unplacedBeatsDoc: "[]",
      projectId: "project-1",
      version: 0,
    });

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
    mockLoadSceneFull.mockResolvedValue({
      content: "",
      unplacedBeatsDoc: "invalid-json",
      projectId: "project-1",
      version: 0,
    });

    await expect(addUnplacedBeatFromGrid("s1", "beat")).rejects.toThrow();
    expect(mockSaveSceneBeatsOnly).not.toHaveBeenCalled();
  });

  it("DB の空配列も hydrated として保持し、strict commit時の再読込を不要にする", async () => {
    mockLoadSceneFull.mockResolvedValue({
      content: "",
      unplacedBeatsDoc: "[]",
      projectId: "project-1",
      version: 0,
    });

    await addUnplacedBeatFromGrid("s1", "first");
    await addUnplacedBeatFromGrid("s1", "second");

    expect(mockLoadSceneFull).toHaveBeenCalledTimes(2);
  });

  it("追加後に saveSceneBeatsOnly を呼ぶ", async () => {
    mockLoadSceneFull.mockResolvedValue({
      content: "",
      unplacedBeatsDoc: "[]",
      projectId: "project-1",
      version: 0,
    });

    await addUnplacedBeatFromGrid("s1", "テスト");

    expect(mockSaveSceneBeatsOnly).toHaveBeenCalledOnce();
    expect(mockSaveSceneBeatsOnly.mock.calls[0][0]).toBe("s1");
  });

  it("DB 書き込み失敗時はストアを元に戻して例外を伝播する", async () => {
    const existing = [makeExistingBeat("b-existing", "既存")];
    useUnplacedBeatsStore.getState().setBeats("s1", existing, "load");
    mockSaveSceneBeatsOnly.mockRejectedValueOnce(new Error("disk full"));

    await expect(addUnplacedBeatFromGrid("s1", "失敗するbeat")).rejects.toThrow(
      "disk full",
    );

    const beats = useUnplacedBeatsStore.getState().getBeats("s1");
    expect(beats).toHaveLength(1);
    expect(beats[0].id).toBe("b-existing");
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
});

describe("Grid の初期読込みで壊れた行（null の要素）を飛ばして開く", () => {
  function mockBrokenDoc() {
    mockLoadSceneFull.mockResolvedValue({
      content: "",
      unplacedBeatsDoc: JSON.stringify([
        makeExistingBeat("b-1", "一つ目"),
        null,
        makeExistingBeat("b-2", "二つ目"),
      ]),
      projectId: "project-1",
      version: 0,
    });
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

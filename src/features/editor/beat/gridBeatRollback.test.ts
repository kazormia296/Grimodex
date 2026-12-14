import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { onSceneVersionHandoff } from "../sceneVersionHandoff";
import { saveUnplacedBeatDraftFromGrid } from "./addUnplacedBeatFromGrid";
import { editUnplacedBeatFromGrid } from "./editUnplacedBeatFromGrid";
import { buildUnplacedBeatPreview } from "./unplacedBeatPreview";
import { useUnplacedBeatsStore, type UnplacedBeat } from "./unplacedBeatsStore";

function beat(id: string, text: string): UnplacedBeat {
  return {
    id,
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [{ type: "text", text }],
  };
}

const store = useUnplacedBeatsStore.getState();
const target = beat("b2", "元");
target.content[0].marks = [{ type: "authorship", attrs: { source: "ai" } }];

beforeEach(() => {
  vi.spyOn(api, "loadSceneFull").mockResolvedValue({
    content: "",
    unplacedBeatsDoc: "[]",
    projectId: "project-1",
    version: 1,
  });
  useTreeStore.setState({
    hydratedWorkspaceOpenRevision: 7,
    setNodePreview: vi.fn(useTreeStore.getInitialState().setNodePreview),
    nodePreviews: {
      s1: { placed: null, unplaced: '["仮"]', unplacedBeatIds: ["b2"] },
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  store.resetForProject();
  useTreeStore.setState(useTreeStore.getInitialState(), true);
});

it.each([
  ["書換え", "Grid"],
  ["空文字の削除", ""],
])(
  "追加欄の再保存で番号が重複していれば変更前に拒否する（%s）",
  async (_, text) => {
    const other = beat("b2", "別の文");
    other.content[0].marks = [
      { type: "authorship", attrs: { source: "human" } },
    ];
    const loaded = [target, other];
    store.setBeats("s1", loaded, "load");
    const notified = vi.fn();
    store.subscribe("s1", notified);
    const save = vi
      .spyOn(api, "saveSceneBeatsOnly")
      .mockRejectedValue(new Error("disk full"));

    await expect(
      saveUnplacedBeatDraftFromGrid("s1", "b2", text),
    ).rejects.toThrow("Grid Beat edit target is unavailable: b2");
    expect(store.getBeats("s1")).toBe(loaded);
    expect(notified).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  },
);

it("別の行の表示を作れなくても保存の例外をそのまま返す", async () => {
  const broken = { ...beat("b1", ""), content: [null] };
  vi.mocked(api.loadSceneFull).mockResolvedValueOnce({
    content: "",
    unplacedBeatsDoc: JSON.stringify([broken]),
    projectId: "project-1",
    version: 1,
  });
  const error = new Error("disk full");
  vi.spyOn(api, "saveSceneBeatsOnly").mockRejectedValueOnce(error);
  await expect(saveUnplacedBeatDraftFromGrid("s1", "b2", "Grid")).rejects.toBe(
    error,
  );
  expect(store.getBeats("s1")).toEqual([broken]);
  expect(useTreeStore.getState().setNodePreview).not.toHaveBeenCalled();
  expect(useTreeStore.getState().nodePreviews.s1).toMatchObject({
    unplaced: '["仮"]',
    unplacedBeatIds: ["b2"],
  });
});

it("戻しの同期通知で表示を作れなくても保存の例外をそのまま返す", async () => {
  const rows = Array.from({ length: 8 }, (_, i) => beat(`row${i}`, "行"));
  const broken = { ...beat("broken", ""), content: {} };
  vi.mocked(api.loadSceneFull).mockResolvedValueOnce({
    content: "",
    unplacedBeatsDoc: JSON.stringify([...rows, broken]),
    projectId: "project-1",
    version: 1,
  });
  store.subscribe("s1", () => buildUnplacedBeatPreview(store.getBeats("s1")));
  const error = new Error("disk full");
  vi.spyOn(api, "saveSceneBeatsOnly").mockImplementationOnce(async () => {
    store.reorder("s1", 9, 0);
    store.removeBeat("s1", "row0");
    throw error;
  });
  await expect(saveUnplacedBeatDraftFromGrid("s1", "b2", "Grid")).rejects.toBe(
    error,
  );
  expect(store.getBeats("s1")).toEqual([...rows.slice(1), broken]);
  expect(useTreeStore.getState().setNodePreview).not.toHaveBeenCalled();
  expect(useTreeStore.getState().nodePreviews.s1).toMatchObject({
    unplaced: '["仮"]',
    unplacedBeatIds: ["b2"],
  });
});

describe.each([
  ["追加", saveUnplacedBeatDraftFromGrid, "Grid"],
  ["書換え", editUnplacedBeatFromGrid, "Grid"],
  ["空文字の削除", editUnplacedBeatFromGrid, ""],
  ["追加欄の書換え", saveUnplacedBeatDraftFromGrid, "Grid"],
  ["追加欄の空文字の削除", saveUnplacedBeatDraftFromGrid, ""],
] as const)("Grid の%s失敗", (operation, save, text) => {
  const first = beat("b1", "前");
  const original = operation === "追加" ? [first] : [first, target];

  async function failSave(duringSave: () => void) {
    store.setBeats("s1", original, "load");
    const received = vi.fn();
    const stop = onSceneVersionHandoff("s1", received);
    const error = new Error("disk full");
    vi.spyOn(api, "saveSceneBeatsOnly").mockImplementationOnce(async () => {
      await Promise.resolve();
      expect(store.getBeats("s1")).toEqual(
        text ? [first, beat("b2", text)] : [first],
      );
      duringSave();
      throw error;
    });
    try {
      await expect(save("s1", "b2", text)).rejects.toBe(error);
      expect(received).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  }

  if (text && operation !== "追加") {
    it("種別を残して元の本文と出典を戻す", async () => {
      await failSave(() =>
        store.updateBeat("s1", "b2", { beatType: "summary" }),
      );
      const restored = store.getBeats("s1")[1];
      expect(restored.beatType).toBe("summary");
      expect(restored.content).toBe(target.content);
      expect(useTreeStore.getState().nodePreviews.s1.unplaced).toBe(
        '["前","元"]',
      );
    });
  }

  if (text) {
    const name =
      operation === "追加"
        ? "同じ本文を持つ別番号の複製だけが残れば通知しない"
        : "同じ本文を持つ別番号の複製を残し元の行を戻して通知する";
    it(name, async () => {
      const notified = vi.fn();
      await failSave(() => {
        store.addBeat("s1", { ...store.getBeats("s1")[1], id: "copy" });
        store.removeBeat("s1", "b2");
        store.subscribe("s1", notified);
      });
      expect(store.getBeats("s1")).toEqual([...original, beat("copy", "Grid")]);
      expect(notified).toHaveBeenCalledTimes(operation === "追加" ? 0 : 1);
    });
  }

  if (operation !== "追加") {
    it("読込みで消えた行だけを出典付きで元の位置に戻す", async () => {
      const loaded = [beat("b1", "読込後"), beat("external", "外部")];
      await failSave(() => store.setBeats("s1", loaded, "load"));
      expect(store.getBeats("s1")).toEqual([loaded[0], target, loaded[1]]);
      expect(useTreeStore.getState().nodePreviews.s1).toMatchObject({
        unplaced: '["読込後","元","外部"]',
        unplacedBeatIds: ["b1", "b2", "external"],
      });
    });
  }

  it("読込み後は通知せずカードの本文と番号を揃える", async () => {
    const loaded = [beat("b2", "Grid"), beat("external", "外部")];
    const notified = vi.fn();
    await failSave(() => {
      store.subscribe("s1", notified);
      store.setBeats("s1", loaded, "load");
    });
    expect(store.getBeats("s1")).toBe(loaded);
    expect(notified).not.toHaveBeenCalled();
    expect(useTreeStore.getState().nodePreviews.s1).toMatchObject({
      unplaced: '["Grid","外部"]',
      unplacedBeatIds: ["b2", "external"],
    });
  });

  it.each(['[null,{"id":"b2","content":[]}]', "{}"])(
    "読込みが不正でも保存の例外と読込み結果を保つ（%s）",
    async (doc) => {
      const loaded = JSON.parse(doc);
      await failSave(() => store.setBeats("s1", loaded, "load"));
      expect(store.getBeats("s1")).toBe(loaded);
    },
  );

  it("作品切替で消えた場面も表示も書かない", async () => {
    await failSave(store.resetForProject);
    expect(useUnplacedBeatsStore.getState().sceneBeats).not.toHaveProperty(
      "s1",
    );
    expect(useTreeStore.getState().setNodePreview).not.toHaveBeenCalled();
  });

  it("木の世代だけ変われば置き場は戻し表示は書かない", async () => {
    await failSave(() =>
      useTreeStore.setState({ hydratedWorkspaceOpenRevision: 8 }),
    );
    expect(store.getBeats("s1")).toEqual(original);
    expect(useTreeStore.getState().setNodePreview).not.toHaveBeenCalled();
  });

  it("木を開き直した後は中央の同期通知経由でも表示を書かない", async () => {
    await failSave(() => {
      store.subscribe("s1", () => {
        const { unplacedBeatPreview: unplaced, unplacedBeatIds } =
          buildUnplacedBeatPreview(store.getBeats("s1"));
        useTreeStore
          .getState()
          .setNodePreview("s1", { unplaced, unplacedBeatIds });
      });
      useTreeStore.setState({ hydratedWorkspaceOpenRevision: 8 });
    });
    expect(store.getBeats("s1")).toEqual(original);
    expect(useTreeStore.getState().setNodePreview).not.toHaveBeenCalled();
  });

  it("読込みで同じ番号が2件になっても全行を残す", async () => {
    const loaded = [beat("b2", "一"), first, beat("b2", "二")];
    await failSave(() => store.setBeats("s1", loaded, "load"));
    expect(store.getBeats("s1")).toEqual(loaded);
    expect(useTreeStore.getState().nodePreviews.s1.unplacedBeatIds).toEqual([
      "",
      "b1",
      "",
    ]);
  });
});

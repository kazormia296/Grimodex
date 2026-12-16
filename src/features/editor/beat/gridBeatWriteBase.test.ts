import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadSceneFull, saveSceneBeatsOnly } from "@/features/tree/api";
import { onSceneVersionHandoff } from "../sceneVersionHandoff";
import {
  chooseGridBeatBase,
  prepareUnplacedBeatsForGrid,
  saveUnplacedBeatDraftFromGrid,
} from "./addUnplacedBeatFromGrid";
import {
  editUnplacedBeatFromGrid,
  loadBeatTextById,
} from "./editUnplacedBeatFromGrid";
import {
  beatDocOf,
  clearAllUnplacedBeatBases,
  getUnplacedBeatBasis,
  recordUnplacedBeatBasis,
} from "./unplacedBeatBasis";
import { useUnplacedBeatsStore, type UnplacedBeat } from "./unplacedBeatsStore";
import { setLoadedBeats } from "./unplacedBeatLoad";

// 試験の DB は node:sqlite の 1 行と束縛の 1 行。別窓は行と版だけを進め、この窓の置き場には触らない。
const execute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tauri", () => ({ invoke: execute }));
vi.mock("@/features/tree/api", () => ({
  loadSceneFull: vi.fn(),
  saveSceneBeatsOnly: vi.fn(),
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: { getState: () => ({ setNodePreview: () => {} }) },
}));

const SCENE = "s";
let sqlite: DatabaseSync;

function beat(id: string, text: string): UnplacedBeat {
  return {
    id,
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [{ type: "text", text }],
  };
}

function texts(beats: UnplacedBeat[]): string[] {
  return beats.map((b) => b.content[0]?.text ?? "");
}

function dbBeats(): UnplacedBeat[] {
  const row = sqlite
    .prepare("SELECT unplaced_beats_doc AS doc FROM tree_nodes WHERE id = ?")
    .get(SCENE) as { doc: string };
  return JSON.parse(row.doc) as UnplacedBeat[];
}

function dbTexts(): string[] {
  return texts(dbBeats());
}

function storeTexts(): string[] {
  return texts(useUnplacedBeatsStore.getState().getBeats(SCENE));
}

/** 試験の始まりの DB の列を置く（版はそのまま）。 */
function setDb(beats: unknown[]): void {
  sqlite
    .prepare("UPDATE tree_nodes SET unplaced_beats_doc = ? WHERE id = ?")
    .run(JSON.stringify(beats), SCENE);
}

/** 別の窓が DB の列を書く（版を進める）。この窓の置き場は変えない。 */
function otherWindow(beats: unknown[]): void {
  sqlite
    .prepare(
      "UPDATE tree_nodes SET unplaced_beats_doc = ?, version = version + 1 WHERE id = ?",
    )
    .run(JSON.stringify(beats), SCENE);
}

beforeEach(() => {
  // 前の試験の呼び出しの記録と、基点・確定した行を残さない（書込みの回数を数えるため）。
  vi.clearAllMocks();
  vi.mocked(saveSceneBeatsOnly).mockReset();
  clearAllUnplacedBeatBases();
  const { DatabaseSync: Database } = process.getBuiltinModule("node:sqlite");
  sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE tree_nodes (
      id TEXT PRIMARY KEY, project_id TEXT, version INTEGER, node_type TEXT,
      archived_at TEXT, source_uri TEXT, content TEXT, unplaced_beats_doc TEXT
    );
    CREATE TABLE narrative_scene_scope_bindings (
      project_id TEXT, scene_id TEXT, version INTEGER, scene_incarnation_id TEXT,
      PRIMARY KEY (project_id, scene_id)
    );
    INSERT INTO tree_nodes VALUES ('s', 'p', 1, 'scene', NULL, NULL, '{}', '[]');
    INSERT INTO narrative_scene_scope_bindings VALUES ('p', 's', 1, 'inc');
  `);
  execute.mockReset().mockImplementation(async (command: string, args) => {
    expect(command).toBe("db_execute");
    return { rows: sqlite.prepare(args.sql).all(...args.params) };
  });
  vi.mocked(loadSceneFull).mockImplementation(async (sceneId: string) => {
    return sqlite
      .prepare(
        "SELECT content, unplaced_beats_doc AS unplacedBeatsDoc, project_id AS projectId, version FROM tree_nodes WHERE id = ?",
      )
      .get(sceneId) as {
      content: string;
      unplacedBeatsDoc: string;
      projectId: string;
      version: number;
    };
  });
  vi.mocked(saveSceneBeatsOnly).mockImplementation(
    async (sceneId: string, payload) => {
      const written = sqlite
        .prepare(
          "UPDATE tree_nodes SET unplaced_beats_doc = ?, version = version + 1 WHERE id = ? AND project_id = ? AND version = ?",
        )
        .run(
          payload.unplacedBeatsDoc,
          sceneId,
          payload.projectId,
          payload.baseVersion,
        );
      if (written.changes !== 1) throw new Error("scene content conflict");
      const row = sqlite
        .prepare("SELECT version FROM tree_nodes WHERE id = ?")
        .get(sceneId) as { version: number };
      return {
        unplacedBeatPreview: null,
        contentVersion: row.version,
        contentUpdatedAt: "2026-01-01T00:00:00.000Z",
      };
    },
  );
  useUnplacedBeatsStore.setState({ sceneBeats: {} });
});

describe("Grid の追加・編集の書込みの基点（W10a-1）", () => {
  it("R-1：別窓が追加した B を、この窓の古い置き場から書いて消さない", async () => {
    const a = beat("a", "A");
    setDb([a]);
    await prepareUnplacedBeatsForGrid(SCENE);
    otherWindow([a, beat("b", "B")]);

    await saveUnplacedBeatDraftFromGrid(SCENE, "c", "C");

    expect(dbTexts()).toEqual(["A", "B", "C"]);
    expect(storeTexts()).toEqual(["A", "B", "C"]);
  });

  it("R-2：別窓が削除した B を、この窓の追加で復活させない", async () => {
    setDb([beat("a", "A"), beat("b", "B")]);
    await prepareUnplacedBeatsForGrid(SCENE);
    otherWindow([beat("a", "A")]);

    await saveUnplacedBeatDraftFromGrid(SCENE, "c", "C");

    expect(dbTexts()).toEqual(["A", "C"]);
    expect(storeTexts()).toEqual(["A", "C"]);
  });

  it("R-3：別窓が編集した X を、この窓が同じ行を編集しても上書きせず拒否する", async () => {
    const x = beat("x", "X0");
    setDb([x]);
    await prepareUnplacedBeatsForGrid(SCENE);
    otherWindow([beat("x", "X1")]);

    await expect(editUnplacedBeatFromGrid("s", "x", "Y", x)).rejects.toThrow(
      "changed",
    );

    expect(dbTexts()).toEqual(["X1"]);
    expect(storeTexts()).toEqual(["X0"]);
    expect(vi.mocked(saveSceneBeatsOnly)).toHaveBeenCalledTimes(0);
  });

  it("R-4：別窓が並べ替えた後の追加は、DB の並びを保ち、追加を末尾に 1 回だけ付ける", async () => {
    const a = beat("a", "A");
    const b = beat("b", "B");
    setDb([a, b]);
    await prepareUnplacedBeatsForGrid(SCENE);
    otherWindow([b, a]);

    await saveUnplacedBeatDraftFromGrid(SCENE, "c", "C");

    expect(dbTexts()).toEqual(["B", "A", "C"]);
    expect(storeTexts()).toEqual(["B", "A", "C"]);
  });

  it("R-5：未保存の生成分（置き場だけにある行）を運び、Grid の追加と一緒に DB に 1 回ずつ残す", async () => {
    setDb([beat("saved", "SAVED")]);
    await prepareUnplacedBeatsForGrid(SCENE);
    useUnplacedBeatsStore.getState().addBeat(SCENE, beat("gen", "GEN"));

    await saveUnplacedBeatDraftFromGrid(SCENE, "grid", "GRID");

    expect(dbTexts()).toEqual(["SAVED", "GEN", "GRID"]);
    expect(storeTexts()).toEqual(["SAVED", "GEN", "GRID"]);
  });

  it("R-6：未保存の生成分と別窓の追加があれば、両方を DB と置き場に残す", async () => {
    setDb([beat("saved", "SAVED")]);
    await prepareUnplacedBeatsForGrid(SCENE);
    useUnplacedBeatsStore.getState().addBeat(SCENE, beat("gen", "GEN"));
    otherWindow([beat("saved", "SAVED"), beat("other", "OTHER")]);

    await saveUnplacedBeatDraftFromGrid(SCENE, "grid", "GRID");

    expect(dbTexts()).toEqual(["SAVED", "OTHER", "GEN", "GRID"]);
    expect(storeTexts()).toEqual(["SAVED", "OTHER", "GEN", "GRID"]);
    expect(saveSceneBeatsOnly).toHaveBeenCalledOnce();
  });

  it("R-7：古い読込みで置き場から行が消えても、その置き場からの追加は DB の行を消さない", async () => {
    const a = beat("a", "A");
    const b = beat("b", "B");
    setDb([a, b]);
    await prepareUnplacedBeatsForGrid(SCENE);
    // 古い読込みの応答（版 1 の [A]）が遅れて届き、置き場と基点を読んだ行に戻す。
    setLoadedBeats(SCENE, [a]);
    recordUnplacedBeatBasis(SCENE, 1, beatDocOf([a]));

    await saveUnplacedBeatDraftFromGrid(SCENE, "c", "C");

    expect(dbTexts()).toEqual(["A", "B", "C"]);
    expect(storeTexts()).toEqual(["A", "B", "C"]);
  });

  it("R-8：書込みが拒まれたら、仮に入れた行だけを戻し、DB は変えない", async () => {
    setDb([beat("a", "A")]);
    await prepareUnplacedBeatsForGrid(SCENE);
    otherWindow([beat("a", "A"), beat("b", "B")]);
    vi.mocked(saveSceneBeatsOnly).mockRejectedValueOnce(
      new Error("scene content conflict"),
    );

    await expect(
      saveUnplacedBeatDraftFromGrid(SCENE, "c", "C"),
    ).rejects.toThrow("scene content conflict");

    expect(dbTexts()).toEqual(["A", "B"]);
    expect(storeTexts()).toEqual(["A"]);
  });

  it("R-8（編集）：書込みが拒まれたら、編集した行だけを元の値に戻す", async () => {
    const x0 = beat("x", "X0");
    setDb([x0, beat("y", "Y")]);
    await prepareUnplacedBeatsForGrid(SCENE);
    vi.mocked(saveSceneBeatsOnly).mockRejectedValueOnce(
      new Error("scene content conflict"),
    );

    await expect(editUnplacedBeatFromGrid("s", "x", "X1", x0)).rejects.toThrow(
      "scene content conflict",
    );

    expect(dbTexts()).toEqual(["X0", "Y"]);
    expect(storeTexts()).toEqual(["X0", "Y"]);
  });

  it("R-9：書込みに、読んだ場面の束縛（有効先）を渡す", async () => {
    setDb([]);

    await saveUnplacedBeatDraftFromGrid(SCENE, "c", "C");

    expect(
      vi.mocked(saveSceneBeatsOnly).mock.calls[0][1].expectedTarget,
    ).toEqual({ liveSceneFileBacked: false, sceneIncarnationId: "inc" });
  });

  it("R-10：DB の配列の null の要素は飛ばし、書いた列に残さない", async () => {
    setDb([beat("a", "A"), null, beat("b", "B")]);

    await saveUnplacedBeatDraftFromGrid(SCENE, "c", "C");

    const written = JSON.parse(
      vi.mocked(saveSceneBeatsOnly).mock.calls[0][1].unplacedBeatsDoc,
    ) as unknown[];
    expect(written.every((row) => row != null && typeof row === "object")).toBe(
      true,
    );
    expect(dbTexts()).toEqual(["A", "B", "C"]);
  });

  it("R-12：書込みの後に古い読込みが届いても、次の追加は X を消さず、DB の今の列に当てて書く", async () => {
    setDb([]);
    await saveUnplacedBeatDraftFromGrid(SCENE, "x", "X");
    // 書込みの前の古い応答（空の列、版 1）が遅れて届き、置き場と基点を読んだ行に戻す。
    setLoadedBeats(SCENE, []);
    recordUnplacedBeatBasis(SCENE, 1, beatDocOf([]));

    await saveUnplacedBeatDraftFromGrid(SCENE, "y", "Y");

    expect(dbTexts()).toEqual(["X", "Y"]);
    expect(storeTexts()).toEqual(["X", "Y"]);
    // 成功の後の基点は、書いた列と版（版 3）に戻る。
    expect(getUnplacedBeatBasis(SCENE)).toEqual({
      version: 3,
      doc: beatDocOf(dbBeats()),
    });
  });

  it("R-13：書込みの間に読込みが置き場を置き換えたら、成功しても置き場・基点・版の引継ぎを変えない", async () => {
    setDb([beat("a", "A")]);
    await prepareUnplacedBeatsForGrid(SCENE);
    const basisBefore = getUnplacedBeatBasis(SCENE);
    const write = vi.mocked(saveSceneBeatsOnly).getMockImplementation()!;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(saveSceneBeatsOnly).mockImplementationOnce(async (...args) => {
      await gate;
      return write(...args);
    });
    const received = vi.fn();
    const unsubscribe = onSceneVersionHandoff(SCENE, received);

    const pending = saveUnplacedBeatDraftFromGrid(SCENE, "c", "C");
    await vi.waitFor(() => {
      expect(vi.mocked(saveSceneBeatsOnly)).toHaveBeenCalledOnce();
    });
    // 書込みの間に、読込みが置き場を別の内容に置き換える。
    setLoadedBeats(SCENE, [beat("r", "RELOADED")]);
    finish();
    await pending;
    unsubscribe();

    expect(storeTexts()).toEqual(["RELOADED"]);
    expect(getUnplacedBeatBasis(SCENE)).toEqual(basisBefore);
    expect(received).not.toHaveBeenCalled();
  });

  it("R-15：書込みの間に別の場面の置き場を入れ替えても、この場面の行単位の編集だけなら版の引継ぎは止めない", async () => {
    setDb([beat("a", "A")]);
    await prepareUnplacedBeatsForGrid(SCENE);
    const write = vi.mocked(saveSceneBeatsOnly).getMockImplementation()!;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(saveSceneBeatsOnly).mockImplementationOnce(async (...args) => {
      await gate;
      return write(...args);
    });
    const received = vi.fn();
    const unsubscribe = onSceneVersionHandoff(SCENE, received);

    const pending = saveUnplacedBeatDraftFromGrid(SCENE, "c", "C");
    await vi.waitFor(() => {
      expect(vi.mocked(saveSceneBeatsOnly)).toHaveBeenCalledOnce();
    });
    // 書込みの間に、この場面の行を一つ手元で編集し（行単位の変更）、別の場面の置き場を丸ごと入れ替える。
    useUnplacedBeatsStore
      .getState()
      .updateBeat(SCENE, "a", { content: [{ type: "text", text: "A手元" }] });
    useUnplacedBeatsStore
      .getState()
      .setBeats("別の場面", [beat("x", "X")], "load");
    finish();
    await pending;
    unsubscribe();

    // 別の場面の入れ替えは、この場面の版の引継ぎを止めない。手元の編集は置き場に残す。
    expect(received).toHaveBeenCalledOnce();
    expect(received).toHaveBeenCalledWith(
      expect.objectContaining({ storeEdited: true }),
    );
    expect(storeTexts()).toEqual(["A手元", "C"]);
  });

  it("R-16：削除の書込みが拒まれても、書込みの間に置き場が別の窓の列で丸ごと入れ替わっていたら、消した行を戻さず表示だけ読み直す", async () => {
    setDb([beat("a", "A"), beat("b", "B"), beat("c", "C")]);
    await prepareUnplacedBeatsForGrid(SCENE);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(saveSceneBeatsOnly).mockImplementationOnce(async () => {
      await gate;
      throw new Error("disk full");
    });

    const pending = saveUnplacedBeatDraftFromGrid(SCENE, "b", "");
    await vi.waitFor(() => {
      expect(vi.mocked(saveSceneBeatsOnly)).toHaveBeenCalledOnce();
    });
    // 書込みの間に、置き場を別の窓の列（B は無い）で丸ごと入れ替える。
    setLoadedBeats(SCENE, [beat("a", "A"), beat("c", "C")]);
    finish();
    await expect(pending).rejects.toThrow("disk full");

    // 別の窓の列に、消した B を戻さない。DB も変えない。
    expect(storeTexts()).toEqual(["A", "C"]);
    expect(dbTexts()).toEqual(["A", "B", "C"]);
  });

  it("R-16（並べ替え）：削除の書込みが拒まれ、書込みの間に並べ替えだけが入っていたら、並べ替えを残して消した行を戻す", async () => {
    setDb([beat("a", "A"), beat("b", "B"), beat("c", "C")]);
    await prepareUnplacedBeatsForGrid(SCENE);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(saveSceneBeatsOnly).mockImplementationOnce(async () => {
      await gate;
      throw new Error("disk full");
    });

    const pending = saveUnplacedBeatDraftFromGrid(SCENE, "b", "");
    await vi.waitFor(() => {
      expect(vi.mocked(saveSceneBeatsOnly)).toHaveBeenCalledOnce();
    });
    // 書込みの間に、利用者が置き場の行を並べ替える（列の入れ替えではない）。
    useUnplacedBeatsStore.getState().reorder(SCENE, 0, 1);
    finish();
    await expect(pending).rejects.toThrow("disk full");

    expect(storeTexts()).toEqual(["C", "B", "A"]);
    expect(dbTexts()).toEqual(["A", "B", "C"]);
  });

  it("R-17：追加欄の保存の途中で同じ番号を開き直すと、表示の文は手元の文、基点は DB が持っていた行を返す", async () => {
    setDb([beat("a", "A")]);
    await prepareUnplacedBeatsForGrid(SCENE);
    const write = vi.mocked(saveSceneBeatsOnly).getMockImplementation()!;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(saveSceneBeatsOnly).mockImplementationOnce(async (...args) => {
      await gate;
      return write(...args);
    });

    // 追加欄から同じ番号の行を書き換える（保存の途中）。
    const pending = saveUnplacedBeatDraftFromGrid(SCENE, "a", "A2");
    await vi.waitFor(() => {
      expect(vi.mocked(saveSceneBeatsOnly)).toHaveBeenCalledOnce();
    });
    // 保存の途中で開き直す。
    const loaded = await loadBeatTextById(SCENE, "a");
    finish();
    await pending;

    expect(loaded?.text).toBe("A2");
    expect(loaded?.before.content[0]?.text).toBe("A");
  });

  it("R-14：別窓の最新の列に手元の追加分を順に足し、Grid の追加を DB の版と束縛で書く", async () => {
    const a = beat("a", "A");
    const first = beat("first", "手元1");
    const second = beat("second", "手元2");
    setDb([a]);
    await prepareUnplacedBeatsForGrid(SCENE);
    useUnplacedBeatsStore.getState().setBeats(SCENE, [first, a, second]);
    const latest = [beat("other", "別窓"), beat("a", "別窓の編集")];
    otherWindow(latest);

    await saveUnplacedBeatDraftFromGrid(SCENE, "grid", "GRID");

    const written = [...latest, first, second, beat("grid", "GRID")];
    expect(saveSceneBeatsOnly).toHaveBeenCalledExactlyOnceWith(SCENE, {
      unplacedBeatsDoc: JSON.stringify(written),
      projectId: "p",
      baseVersion: 2,
      expectedTarget: { liveSceneFileBacked: false, sceneIncarnationId: "inc" },
    });
    expect(dbBeats()).toEqual(written);
  });

  const a = beat("a", "A");
  it.each([
    { name: "R-15：追加分の番号が DB と重なる", local: [a, beat("b", "手元")] },
    { name: "R-16：手元に未保存の編集がある", local: [{ ...a, pov: "変更" }] },
    { name: "R-17：手元に未保存の削除がある", local: [] },
    { name: "R-18：追加分に番号が無い", local: [a, beat("", "手元")] },
    {
      name: "R-19：手元の追加分の番号が重なる",
      local: [a, beat("g", "手元1"), beat("g", "手元2")],
    },
  ])("$name時は、別窓の変更と合わせず保存を拒む", async ({ local }) => {
    setDb([a]);
    await prepareUnplacedBeatsForGrid(SCENE);
    useUnplacedBeatsStore.getState().setBeats(SCENE, local);
    const latest = [a, beat("b", "別窓")];
    otherWindow(latest);

    await expect(
      saveUnplacedBeatDraftFromGrid(SCENE, "grid", "GRID"),
    ).rejects.toThrow("stale-base");

    expect(saveSceneBeatsOnly).not.toHaveBeenCalled();
    expect(dbBeats()).toEqual(latest);
    expect(useUnplacedBeatsStore.getState().getBeats(SCENE)).toEqual(local);
  });

  it("表示できない content の行も、別の行の追加で DB と置き場に残る", async () => {
    const rows = [[null], "文字列", 42, null].map((content, i) => ({
      ...beat(`bad-${i}`, ""),
      content,
    }));
    setDb(rows);

    await saveUnplacedBeatDraftFromGrid(SCENE, "grid", "GRID");

    const written = [...rows, beat("grid", "GRID")];
    expect(dbBeats()).toEqual(written);
    expect(useUnplacedBeatsStore.getState().getBeats(SCENE)).toEqual(written);
  });

  it("行自体が配列なら invalid-beats で拒み、保存しない", async () => {
    setDb([[]]);
    await expect(
      saveUnplacedBeatDraftFromGrid(SCENE, "grid", "GRID"),
    ).rejects.toThrow("invalid-beats");
    expect(saveSceneBeatsOnly).not.toHaveBeenCalled();
  });

  it("同じ内容の再送は書かない（成功扱い）", async () => {
    setDb([]);
    await saveUnplacedBeatDraftFromGrid(SCENE, "c", "C");
    await saveUnplacedBeatDraftFromGrid(SCENE, "c", "C");

    expect(vi.mocked(saveSceneBeatsOnly)).toHaveBeenCalledOnce();
    expect(dbTexts()).toEqual(["C"]);
  });

  it("R1 と R4：開いた列と、書いて成功した列を基点にする", async () => {
    const a = beat("a", "A");
    setDb([a]);
    await prepareUnplacedBeatsForGrid(SCENE);
    expect(getUnplacedBeatBasis(SCENE)).toEqual({
      version: 1,
      doc: beatDocOf([a]),
    });

    await saveUnplacedBeatDraftFromGrid(SCENE, "c", "C");

    expect(getUnplacedBeatBasis(SCENE)).toEqual({
      version: 2,
      doc: beatDocOf(dbBeats()),
    });
  });

  it("R7：場面の置き場を消すと、基点も消える", async () => {
    setDb([beat("a", "A")]);
    await prepareUnplacedBeatsForGrid(SCENE);

    useUnplacedBeatsStore.getState().clearScene(SCENE);

    expect(getUnplacedBeatBasis(SCENE)).toBeUndefined();
  });

  it("R7：作品を切り替えると、すべての基点が消える", async () => {
    setDb([beat("a", "A")]);
    await prepareUnplacedBeatsForGrid(SCENE);

    useUnplacedBeatsStore.getState().resetForProject();

    expect(getUnplacedBeatBasis(SCENE)).toBeUndefined();
  });
});

describe("基点の分岐の表（置き場 F・基点 basis・DB R）", () => {
  const a = beat("a", "A");
  const b = beat("b", "B");
  const basisOf = (beats: UnplacedBeat[]) => ({
    version: 1,
    doc: beatDocOf(beats) as string,
  });

  it("基点が無い時は、置き場と DB が同じ時だけ書く", () => {
    expect(chooseGridBeatBase([a], undefined, [a])).toEqual([a]);
    expect(chooseGridBeatBase([a], undefined, [a, b])).toBeNull();
  });

  it("置き場＝基点、DB＝基点なら DB に当てる", () => {
    expect(chooseGridBeatBase([a], basisOf([a]), [a])).toEqual([a]);
  });

  it("置き場＝基点、DB≠基点なら DB に当てる（別窓の行を残す）", () => {
    expect(chooseGridBeatBase([a], basisOf([a]), [b, a])).toEqual([b, a]);
  });

  it("置き場≠基点、DB＝基点なら置き場に当てる（未保存の分を運ぶ）", () => {
    expect(chooseGridBeatBase([a, b], basisOf([a]), [a])).toEqual([a, b]);
  });

  it("基点と同じ文を旧形式の段落で持つ手元の行は編集扱いせず、別窓の削除も保つ", () => {
    const block = {
      ...a,
      content: [{ type: "paragraph", content: a.content }],
    };
    expect(chooseGridBeatBase([block, b], basisOf([a]), [])).toEqual([b]);
  });

  it("置き場≠基点、DB≠基点でも手元が追加だけなら DB の後ろに足す", () => {
    const c = beat("c", "C");
    expect(chooseGridBeatBase([a, b], basisOf([a]), [a, c])).toEqual([a, c, b]);
  });
});

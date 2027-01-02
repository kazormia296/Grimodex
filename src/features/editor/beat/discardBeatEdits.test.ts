// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DocumentKey,
  EditorInstanceId,
} from "@/features/editor/document/documentKey";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { loadSceneFull } from "@/features/tree/api";
import { discardBeatEditsOnClose } from "./discardBeatEdits";
import {
  beatDocOf,
  clearAllUnplacedBeatBases,
  recordUnplacedBeatBasis,
  trackBodySave,
} from "./unplacedBeatBasis";
import { discardBeatEdits, setLoadedBeats } from "./unplacedBeatLoad";
import {
  unplacedBeatEditRevision,
  useUnplacedBeatsStore,
} from "./unplacedBeatsStore";
import type { UnplacedBeat } from "./unplacedBeatsStore";

vi.mock("@/features/tree/api", () => ({ loadSceneFull: vi.fn() }));

const ID = "scene-discard-after-save";
const KEY: DocumentKey = { kind: "tree", id: ID, storage: "database" };
const INSTANCE = "closed-editor" as EditorInstanceId;

function makeBeat(id: string, text: string): UnplacedBeat {
  return {
    id,
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [{ type: "text", text }],
  };
}

const beats = () => useUnplacedBeatsStore.getState().getBeats(ID);
const ids = () => beats().map(({ id }) => id);

/** 閉じた画面の本文の保存を、結果を決めるまで止めておく。 */
function holdSave() {
  let finish!: () => void;
  const save = new Promise<void>((resolve) => {
    finish = resolve;
  });
  trackBodySave(ID, save);
  return finish;
}

/**
 * DB の列は [a, b, c]。閉じた時は、b を本文へ置いたので手元は [a, c]（b は本文にある）。
 * 保存が走っている間に、残った行を変えたり消したりする。
 */
function closeWithBeatPlaced() {
  const dbRows = [makeBeat("a", "a"), makeBeat("b", "b"), makeBeat("c", "c")];
  recordUnplacedBeatBasis(ID, 1, beatDocOf(dbRows));
  vi.mocked(loadSceneFull).mockResolvedValue({
    content: "",
    unplacedBeatsDoc: JSON.stringify(dbRows),
    projectId: "project",
    version: 2,
  } as never);
  setLoadedBeats(ID, [makeBeat("a", "a"), makeBeat("c", "c")]);
  const finish = holdSave();
  discardBeatEditsOnClose(KEY, INSTANCE);
  return finish;
}

describe("discardBeatEditsOnClose: 閉じた後に列が変わった時", () => {
  beforeEach(() => {
    useUnplacedBeatsStore.getState().resetForProject();
    clearAllUnplacedBeatBases();
    vi.mocked(loadSceneFull).mockReset();
    useEditorSessionStore.getState().resetForProject();
  });

  it("残った行を変えても、本文へ置いた字を列へ戻す（変えた行は置き換えない）", async () => {
    const finish = closeWithBeatPlaced();
    useUnplacedBeatsStore
      .getState()
      .setBeats(ID, [makeBeat("a", "changed"), makeBeat("c", "c")], "user");
    finish();
    await vi.waitFor(() => expect(ids()).toContain("b"));
    expect(beats().find(({ id }) => id === "a")?.content[0]?.text).toBe(
      "changed",
    );
    expect(ids().filter((id) => id === "b")).toHaveLength(1);
  });

  it("読んでいる間に別の画面が未保存になったら、本文へ置いた字を列へ戻さない", async () => {
    const dbRows = [makeBeat("a", "a"), makeBeat("b", "b"), makeBeat("c", "c")];
    recordUnplacedBeatBasis(ID, 1, beatDocOf(dbRows));
    vi.mocked(loadSceneFull).mockImplementation(async () => {
      useEditorSessionStore
        .getState()
        .setDocumentDirty(KEY, true, "other-editor" as EditorInstanceId);
      return {
        content: "",
        unplacedBeatsDoc: JSON.stringify(dbRows),
        projectId: "project",
        version: 2,
      } as never;
    });
    setLoadedBeats(ID, [makeBeat("a", "a"), makeBeat("c", "c")]);
    const finish = holdSave();
    discardBeatEditsOnClose(KEY, INSTANCE);
    useUnplacedBeatsStore
      .getState()
      .setBeats(ID, [makeBeat("a", "changed"), makeBeat("c", "c")], "user");
    finish();
    await vi.waitFor(() => expect(loadSceneFull).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ids()).not.toContain("b");
    useEditorSessionStore
      .getState()
      .setDocumentDirty(KEY, false, "other-editor" as EditorInstanceId);
  });

  it("壊れた行が一つあっても、ほかの本文へ置いた字は列へ戻す", async () => {
    const broken = {
      id: "broken",
      beatType: "free",
      pov: null,
      collapsed: false,
      content: [{ type: "bulletList", content: "not-an-array" }],
    } as unknown as UnplacedBeat;
    const healthy = [
      makeBeat("a", "a"),
      makeBeat("b", "b"),
      makeBeat("c", "c"),
    ];
    // 基点は健全な行だけで記録する（壊れた行は DB の JSON にだけある）。
    recordUnplacedBeatBasis(ID, 1, beatDocOf(healthy));
    const dbRows = [...healthy, broken];
    vi.mocked(loadSceneFull).mockResolvedValue({
      content: "",
      unplacedBeatsDoc: JSON.stringify(dbRows),
      projectId: "project",
      version: 2,
    } as never);
    setLoadedBeats(ID, [makeBeat("a", "a"), makeBeat("c", "c")]);
    const finish = holdSave();
    discardBeatEditsOnClose(KEY, INSTANCE);
    useUnplacedBeatsStore
      .getState()
      .setBeats(ID, [makeBeat("a", "changed"), makeBeat("c", "c")], "user");
    finish();
    await vi.waitFor(() => expect(ids()).toContain("b"));
    expect(ids()).not.toContain("broken");
  });

  it("閉じた時にあった行を消したら、読み直しても消した行を戻さない", async () => {
    const finish = closeWithBeatPlaced();
    useUnplacedBeatsStore.getState().setBeats(ID, [makeBeat("a", "a")], "user");
    finish();
    await vi.waitFor(() => expect(ids()).toContain("b"));
    expect(ids()).not.toContain("c");
  });
});

describe("discardBeatEdits: 捨てた列の編集", () => {
  beforeEach(() => {
    useUnplacedBeatsStore.getState().resetForProject();
    clearAllUnplacedBeatBases();
  });

  it("捨てた後の列の行は、新しい版として扱われる（捨てると選んだ編集だけを置き換える）", () => {
    const saved = [makeBeat("a", "a"), makeBeat("b", "b")];
    recordUnplacedBeatBasis(ID, 1, beatDocOf(saved));
    useUnplacedBeatsStore.getState().setBeats(ID, saved, "load");
    useUnplacedBeatsStore
      .getState()
      .setBeats(ID, [makeBeat("a", "typed"), makeBeat("b", "b")], "user");
    discardBeatEdits(ID);
    const restored = beats().find(({ id }) => id === "a");
    expect(restored?.content[0]?.text).toBe("a");
    expect(unplacedBeatEditRevision(restored!.content)).toBeGreaterThan(0);
  });
});

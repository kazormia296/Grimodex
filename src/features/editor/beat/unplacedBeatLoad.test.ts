// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  _resetGridBeatMutationQueueForTests,
  isGridBeatMutationRunning,
  runGridBeatMutation,
} from "./gridBeatMutationQueue";
import {
  beatDocOf,
  beatsForBodySave,
  clearAllUnplacedBeatBases,
  getUnplacedBeatBasis,
  recordUnplacedBeatBasis,
} from "./unplacedBeatBasis";
import {
  isUnplacedBeatLoading,
  isUnplacedBeatReadStale,
  keepBeatsThroughLoad,
  loadUnplacedBeatDoc,
  rereadUnplacedBeatList,
  setLoadedBeats,
  startUnplacedBeatRead,
  useBeginUnplacedBeatLoad,
} from "./unplacedBeatLoad";
import { useUnplacedBeatsStore } from "./unplacedBeatsStore";
import type { UnplacedBeat } from "./unplacedBeatsStore";

const ID = "scene-keep-through-load";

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

beforeEach(() => {
  useUnplacedBeatsStore.getState().resetForProject();
  _resetGridBeatMutationQueueForTests();
  clearAllUnplacedBeatBases();
});

describe("setLoadedBeats", () => {
  it("残す分と同じ番号の読込みの内容が勝ち、順も一度だけも読込みのとおりになる", () => {
    const kept = makeBeat("kept", "generated");
    useUnplacedBeatsStore.getState().addBeat(ID, kept);
    const release = keepBeatsThroughLoad([kept]);

    setLoadedBeats(ID, [
      makeBeat("a", "a"),
      makeBeat("kept", "loaded"),
      makeBeat("c", "c"),
    ]);

    expect(beats()).toEqual([
      makeBeat("a", "a"),
      makeBeat("kept", "loaded"),
      makeBeat("c", "c"),
    ]);
    release();
  });

  it("読込みの列に無い残す分は、読込みの列の後ろだけに付く", () => {
    const kept = makeBeat("kept", "generated");
    useUnplacedBeatsStore.getState().addBeat(ID, kept);
    const release = keepBeatsThroughLoad([kept]);

    setLoadedBeats(ID, [makeBeat("a", "a")]);

    expect(beats()).toEqual([makeBeat("a", "a"), kept]);
    release();
  });

  it("解除した分は、後の読込みで戻らない", () => {
    const kept = makeBeat("kept", "generated");
    useUnplacedBeatsStore.getState().addBeat(ID, kept);
    const release = keepBeatsThroughLoad([kept]);
    release();

    setLoadedBeats(ID, [makeBeat("a", "a")]);

    expect(beats()).toEqual([makeBeat("a", "a")]);
  });

  describe.each([
    ["null", null],
    ["undefined", undefined],
    ["文字列", "broken"],
  ])("壊れた要素（%s）", (_label, broken) => {
    // DB の列が外から壊されていた場合の形。型の上では UnplacedBeat に含まれない。
    const loaded = [
      makeBeat("a", "a"),
      broken,
      makeBeat("b", "b"),
    ] as unknown as UnplacedBeat[];

    it("は飛ばして開き、残す分が無ければ、壊れていない行だけが入る", () => {
      setLoadedBeats(ID, loaded);

      expect(beats()).toEqual([makeBeat("a", "a"), makeBeat("b", "b")]);
    });

    it("は飛ばして開き、残す分が有れば、読込みの行の後ろに付く", () => {
      const kept = makeBeat("kept", "generated");
      useUnplacedBeatsStore.getState().addBeat(ID, kept);
      const release = keepBeatsThroughLoad([kept]);

      setLoadedBeats(ID, loaded);

      expect(beats()).toEqual([makeBeat("a", "a"), makeBeat("b", "b"), kept]);
      release();
    });
  });

  it("中身が配列でない行があっても、読込みを止めない", () => {
    const broken = { ...makeBeat("b", ""), content: "壊れた" };
    const loaded = [makeBeat("a", "a"), broken] as unknown as UnplacedBeat[];
    recordUnplacedBeatBasis(ID, 1, "[]");

    setLoadedBeats(ID, loaded);

    expect(beats()).toEqual(loaded);
  });

  it("基点・Grid と同じ行を残す（配列の行は書込み時に Grid が拒む）", () => {
    const rows = [[1], { ...makeBeat("b", ""), content: null }];
    const loaded = [null, 1, ...rows] as unknown as UnplacedBeat[];
    setLoadedBeats(ID, loaded);
    expect(beats()).toEqual(rows);
    expect(beatDocOf(loaded)).toBe(JSON.stringify(beats()));
  });

  it("配列でない読込み（文字列）は見送り、置き場を変えない", () => {
    useUnplacedBeatsStore.getState().addBeat(ID, makeBeat("a", "a"));

    expect(() =>
      setLoadedBeats(ID, "broken" as unknown as UnplacedBeat[]),
    ).not.toThrow();

    expect(beats()).toEqual([makeBeat("a", "a")]);
  });
});

describe("読めない未配置列", () => {
  it("同じ版でも本文の土台に別の原文があれば保存しない", () => {
    loadUnplacedBeatDoc(ID, 1, "[");
    expect(() =>
      beatsForBodySave(ID, "[]", {
        version: 1,
        contentJson: "{}",
        unplacedBeatsDoc: "{",
      }),
    ).toThrow();
  });

  it.each([
    "[",
    JSON.stringify([
      { id: "bad", content: [{ type: "paragraph", content: 1 }] },
    ]),
  ])("初回に残した未保存の追加を表示の基点に含めない（%s）", (raw) => {
    const kept = makeBeat("kept", "generated");
    useUnplacedBeatsStore.getState().addBeat(ID, kept);
    const release = keepBeatsThroughLoad([kept]);
    try {
      loadUnplacedBeatDoc(ID, 1, raw);
    } finally {
      release();
    }
    expect(beats()).toEqual([kept]);
    expect(() => beatsForBodySave(ID, JSON.stringify(beats()), null)).toThrow();
    expect(beatsForBodySave(ID, "[]", null)).toBe(raw);
  });

  it("読めていた列が部分表示になっても直前の表示と未保存の追加を保つ", () => {
    const first = makeBeat("a", "a");
    const extra = makeBeat("b", "b");
    loadUnplacedBeatDoc(ID, 1, JSON.stringify([first]));
    useUnplacedBeatsStore.getState().addBeat(ID, extra);
    const raw = JSON.stringify([
      { id: "bad", content: [{ type: "paragraph", content: 1 }] },
      first,
    ]);
    loadUnplacedBeatDoc(ID, 2, raw);
    expect(beats()).toEqual([first, extra]);
    expect(() => beatsForBodySave(ID, JSON.stringify(beats()), null)).toThrow();
    expect(beatsForBodySave(ID, JSON.stringify([first]), null)).toBe(raw);
  });

  it("一部だけ変換できる列も、再読込みで未保存の追加を消さない", () => {
    const first = makeBeat("a", "a");
    const extra = makeBeat("b", "b");
    const raw = JSON.stringify([
      { id: "bad", content: [{ type: "paragraph", content: 1 }] },
      first,
    ]);
    loadUnplacedBeatDoc(ID, 1, raw);
    useUnplacedBeatsStore.getState().addBeat(ID, extra);
    loadUnplacedBeatDoc(ID, 2, raw);
    expect(beats()).toEqual([first, extra]);
    expect(() =>
      beatsForBodySave(ID, JSON.stringify(beats()), {
        version: 2,
        contentJson: "{}",
        unplacedBeatsDoc: raw,
      }),
    ).toThrow();
  });
});

// W10r-1：読込みの保留（読み直しを含む）と、読み直しの列の判定。
const HOLD = "scene-hold-through-load";
type BeginLoad = ReturnType<typeof useBeginUnplacedBeatLoad>;
type BeatLoadToken = ReturnType<BeginLoad>;

// 試験の途中で残した保留は、場面の離脱と同じ形（cancel）で解く。
const openTokens: BeatLoadToken[] = [];

afterEach(async () => {
  cleanup();
  await act(async () => {
    for (const token of openTokens.splice(0)) token.cancel();
  });
});

const holdBeats = () => useUnplacedBeatsStore.getState().getBeats(HOLD);
const docOf = (beats: UnplacedBeat[]) => JSON.stringify(beats);

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

/** 持ち主（pane）から読込みを一つ始める。 */
function beginLoad(result: { current: BeginLoad }): BeatLoadToken {
  const token = result.current(HOLD);
  openTokens.push(token);
  return token;
}

describe("読込みの保留の解き方（W10r-1）", () => {
  it("読み直しの読込みが失敗しても、保留は読み直しの後に解け、列と基点は変わらない", async () => {
    const { result } = renderHook(() => useBeginUnplacedBeatLoad());
    const current = makeBeat("a", "a");
    useUnplacedBeatsStore.getState().setBeats(HOLD, [current], "load");
    recordUnplacedBeatBasis(HOLD, 3, beatDocOf([current]));
    const basis = getUnplacedBeatBasis(HOLD);
    const token = beginLoad(result);

    token.reread();
    act(() => token.finish());
    await expect(
      rereadUnplacedBeatList(HOLD, new AbortController().signal, () =>
        Promise.reject(new Error("読めない")),
      ),
    ).rejects.toThrow("読めない");
    // 読み直しが済む（settle）までは解かない。
    expect(isUnplacedBeatLoading(HOLD)).toBe(true);

    act(() => token.settle());

    expect(isUnplacedBeatLoading(HOLD)).toBe(false);
    expect(holdBeats()).toEqual([current]);
    expect(getUnplacedBeatBasis(HOLD)).toEqual(basis);
  });

  it("settle は finish の前でも後でも、読み直しが済めば保留を解く", () => {
    const { result } = renderHook(() => useBeginUnplacedBeatLoad());

    const before = beginLoad(result);
    before.reread();
    before.settle();
    // 本体の finish がまだなので、ここでは解かない。
    expect(isUnplacedBeatLoading(HOLD)).toBe(true);
    act(() => before.finish());
    expect(isUnplacedBeatLoading(HOLD)).toBe(false);

    const after = beginLoad(result);
    after.reread();
    act(() => after.finish());
    expect(isUnplacedBeatLoading(HOLD)).toBe(true);
    act(() => after.settle());
    expect(isUnplacedBeatLoading(HOLD)).toBe(false);
  });

  it("場面の離脱（abort と cancel）は、Grid の書込みを待つ途中でも保留を残さない", async () => {
    const { result } = renderHook(() => useBeginUnplacedBeatLoad());
    const gate = deferred();
    const write = runGridBeatMutation(HOLD, () => gate.promise);
    expect(isGridBeatMutationRunning(HOLD)).toBe(true);
    const token = beginLoad(result);
    token.reread();
    act(() => token.finish());
    const readDoc = vi.fn(async () => ({ version: 1, unplacedBeatsDoc: "[]" }));
    const controller = new AbortController();
    const reread = rereadUnplacedBeatList(HOLD, controller.signal, readDoc);

    // 効果の cleanup と同じ順に、離脱させる。
    controller.abort();
    await act(async () => {
      token.cancel();
    });
    await reread;
    act(() => token.settle());

    expect(readDoc).not.toHaveBeenCalled();
    expect(isUnplacedBeatLoading(HOLD)).toBe(false);
    gate.resolve();
    await write;
  });

  it("場面の離脱は、読み中でも保留を残さず、読み終わった後も列を採らない", async () => {
    const { result } = renderHook(() => useBeginUnplacedBeatLoad());
    const current = makeBeat("old", "old");
    useUnplacedBeatsStore.getState().setBeats(HOLD, [current], "load");
    const token = beginLoad(result);
    token.reread();
    act(() => token.finish());
    const started = deferred();
    const read = deferred<{ version: number; unplacedBeatsDoc: string }>();
    const controller = new AbortController();
    const reread = rereadUnplacedBeatList(HOLD, controller.signal, () => {
      started.resolve();
      return read.promise;
    });
    // 読みが始まってから離脱させる。
    await started.promise;

    controller.abort();
    await act(async () => {
      token.cancel();
    });
    expect(isUnplacedBeatLoading(HOLD)).toBe(false);

    read.resolve({
      version: 2,
      unplacedBeatsDoc: docOf([makeBeat("loaded", "loaded")]),
    });
    await reread;
    act(() => token.settle());

    expect(holdBeats()).toEqual([current]);
    expect(getUnplacedBeatBasis(HOLD)).toBeUndefined();
  });

  it("保存の再試行（retry）と読み直しを併用すると、場面を離れるまで保留が続く", async () => {
    const { result } = renderHook(() => useBeginUnplacedBeatLoad());
    const token = beginLoad(result);
    token.retry();
    token.reread();
    act(() => token.finish());
    act(() => token.settle());
    expect(isUnplacedBeatLoading(HOLD)).toBe(true);

    await act(async () => {
      token.cancel();
    });
    expect(isUnplacedBeatLoading(HOLD)).toBe(false);
  });

  it("場面を離れた後に遅れて届いた settle は、次の読込みの解く先を上書きしない", async () => {
    const { result } = renderHook(() => useBeginUnplacedBeatLoad());
    const old = beginLoad(result);
    old.reread();
    act(() => old.finish());
    // 場面を離れる（cleanup）。
    await act(async () => {
      old.cancel();
    });

    const next = beginLoad(result);
    expect(isUnplacedBeatLoading(HOLD)).toBe(true);
    // 次の読込みの本体が終わったのと同じ時に、古い読み直しの後始末が届く。
    act(() => {
      next.finish();
      old.settle();
    });

    expect(isUnplacedBeatLoading(HOLD)).toBe(false);
  });
});

describe("isUnplacedBeatReadStale の分岐（W10r-1）", () => {
  const a = makeBeat("a", "a");

  it("Grid の書込みの途中は、内容が同じでも採らない", async () => {
    useUnplacedBeatsStore.getState().setBeats(HOLD, [a], "load");
    const start = startUnplacedBeatRead(HOLD);
    const gate = deferred();
    const write = runGridBeatMutation(HOLD, () => gate.promise);

    expect(isUnplacedBeatReadStale(HOLD, start, docOf([a]))).toBe(true);

    gate.resolve();
    await write;
  });

  it("変化が無ければ、読んだ列の内容によらず採る", () => {
    useUnplacedBeatsStore.getState().setBeats(HOLD, [a], "load");
    const start = startUnplacedBeatRead(HOLD);

    expect(isUnplacedBeatReadStale(HOLD, start, docOf([a]))).toBe(false);
  });

  it("変化があっても、読んだ列が今の置き場と同じ内容なら採る", () => {
    useUnplacedBeatsStore.getState().setBeats(HOLD, [a], "load");
    const start = startUnplacedBeatRead(HOLD);
    const b = makeBeat("b", "b");
    useUnplacedBeatsStore.getState().addBeat(HOLD, b);

    expect(isUnplacedBeatReadStale(HOLD, start, docOf([a, b]))).toBe(false);
  });

  it("変化があり、読んだ列が読めなければ採らない", () => {
    useUnplacedBeatsStore.getState().setBeats(HOLD, [a], "load");
    const start = startUnplacedBeatRead(HOLD);
    useUnplacedBeatsStore.getState().addBeat(HOLD, makeBeat("b", "b"));

    expect(isUnplacedBeatReadStale(HOLD, start, "{壊れた")).toBe(true);
  });

  it("読込みの間に足した生成分は、読んだ列に無いので採らない", () => {
    useUnplacedBeatsStore.getState().setBeats(HOLD, [a], "load");
    const start = startUnplacedBeatRead(HOLD);
    useUnplacedBeatsStore.getState().addBeat(HOLD, makeBeat("gen", "生成"));

    expect(isUnplacedBeatReadStale(HOLD, start, docOf([a]))).toBe(true);
  });
});

describe("rereadUnplacedBeatList と未保存の編集", () => {
  const saved = makeBeat("a", "a");
  const outside = [saved, makeBeat("b", "外")];
  const reread = (version: number, rows: UnplacedBeat[]) =>
    rereadUnplacedBeatList(HOLD, new AbortController().signal, async () => ({
      version,
      unplacedBeatsDoc: docOf(rows),
    }));
  const conflicts = () => useExternalWriteStore.getState().conflicts;

  beforeEach(() => {
    useExternalWriteStore.getState().clear();
    useUnplacedBeatsStore.getState().setBeats(HOLD, [saved], "load");
    recordUnplacedBeatBasis(HOLD, 1, docOf([saved]));
  });

  it("編集があり外の列が変わっていれば、編集を残して帯を 1 本出す", async () => {
    const edited = makeBeat("a", "打った字");
    useUnplacedBeatsStore
      .getState()
      .updateBeat(HOLD, "a", { content: edited.content });

    await reread(2, outside);

    expect(holdBeats()).toEqual([edited]);
    expect(getUnplacedBeatBasis(HOLD)?.version).toBe(1);
    expect(conflicts()).toHaveLength(1);
  });

  it("編集があり外の列が基点のままなら、編集を残して版だけを進める", async () => {
    const edited = makeBeat("a", "打った字");
    useUnplacedBeatsStore
      .getState()
      .updateBeat(HOLD, "a", { content: edited.content });

    await reread(2, [saved]);

    expect(holdBeats()).toEqual([edited]);
    expect(getUnplacedBeatBasis(HOLD)).toEqual({
      version: 2,
      doc: docOf([saved]),
    });
    expect(conflicts()).toHaveLength(0);
  });

  it("残すと決めた追加分だけの違いなら、帯を出さずに外の列と合わせる", async () => {
    const added = makeBeat("gen", "生成");
    useUnplacedBeatsStore.getState().addBeat(HOLD, added);
    const release = keepBeatsThroughLoad([added]);

    await reread(2, outside);

    expect(holdBeats()).toEqual([...outside, added]);
    expect(conflicts()).toHaveLength(0);
    release();
  });

  it("残すと決めた追加分のほかに編集があれば、帯を出す", async () => {
    const added = makeBeat("gen", "生成");
    useUnplacedBeatsStore.getState().addBeat(HOLD, added);
    const release = keepBeatsThroughLoad([added]);
    const edited = makeBeat("a", "打った字");
    useUnplacedBeatsStore
      .getState()
      .updateBeat(HOLD, "a", { content: edited.content });

    await reread(2, outside);

    expect(holdBeats()).toEqual([edited, added]);
    expect(conflicts()).toHaveLength(1);
    release();
  });
});

describe("rereadUnplacedBeatList の作業場の入替え（中央の読込み）", () => {
  it("読んだ後に作業場が入れ替わっていたら、列も基点も採らない", async () => {
    const current = makeBeat("a", "a");
    useUnplacedBeatsStore.getState().setBeats(HOLD, [current], "load");
    recordUnplacedBeatBasis(HOLD, 1, beatDocOf([current]));
    const basis = getUnplacedBeatBasis(HOLD);

    await rereadUnplacedBeatList(
      HOLD,
      new AbortController().signal,
      async () => ({
        version: 5,
        unplacedBeatsDoc: docOf([makeBeat("b", "b")]),
      }),
      () => true,
    );

    expect(holdBeats()).toEqual([current]);
    expect(getUnplacedBeatBasis(HOLD)).toEqual(basis);
  });

  it("作業場が入れ替わっていなければ、読んだ列と基点を採る", async () => {
    useUnplacedBeatsStore
      .getState()
      .setBeats(HOLD, [makeBeat("a", "a")], "load");
    const loaded = makeBeat("b", "b");

    await rereadUnplacedBeatList(
      HOLD,
      new AbortController().signal,
      async () => ({ version: 5, unplacedBeatsDoc: docOf([loaded]) }),
      () => false,
    );

    expect(holdBeats()).toEqual([loaded]);
    expect(getUnplacedBeatBasis(HOLD)).toEqual({
      version: 5,
      doc: beatDocOf([loaded]),
    });
  });
});

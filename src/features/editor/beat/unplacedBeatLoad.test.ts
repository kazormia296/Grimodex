import { beforeEach, describe, expect, it } from "vitest";
import { keepBeatsThroughLoad, setLoadedBeats } from "./unplacedBeatLoad";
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

  it("配列でない読込み（文字列）は見送り、置き場を変えない", () => {
    useUnplacedBeatsStore.getState().addBeat(ID, makeBeat("a", "a"));

    expect(() =>
      setLoadedBeats(ID, "broken" as unknown as UnplacedBeat[]),
    ).not.toThrow();

    expect(beats()).toEqual([makeBeat("a", "a")]);
  });
});

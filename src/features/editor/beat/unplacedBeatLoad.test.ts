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
});

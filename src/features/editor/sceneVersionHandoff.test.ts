import { afterEach, describe, expect, it, vi } from "vitest";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import { loadUnplacedBeatDoc } from "./beat/unplacedBeatLoad";
import {
  handOffSceneVersion,
  hasWrittenBeats,
  onSceneVersionHandoff,
} from "./sceneVersionHandoff";

const beat = {
  id: "b1",
  beatType: "free" as const,
  pov: null,
  collapsed: false,
  content: [{ type: "text", text: "x" }],
};
/** 以前の欄が保存した箇条書き。置き場は読込みで文字に直して持つ。 */
const listBeat = {
  ...beat,
  content: [
    {
      type: "listItem",
      content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }],
    },
  ],
};

describe("handOffSceneVersion", () => {
  afterEach(() => useUnplacedBeatsStore.getState().resetForProject());

  it("読めない原文が同じなら未保存の追加があっても版だけ渡し、本文は渡さない", () => {
    loadUnplacedBeatDoc("s1", 1, "[");
    expect(hasWrittenBeats("s1", "[")).toBe(true);
    expect(hasWrittenBeats("s1", "[]")).toBe(false);
    useUnplacedBeatsStore.getState().addBeat("s1", beat);
    expect(hasWrittenBeats("s1", "[")).toBe(false);
    const receiver = vi.fn();
    const off = onSceneVersionHandoff("s1", receiver);
    try {
      handOffSceneVersion("s1", { from: 1, to: 2, unplacedBeatsDoc: "[ " });
      expect(receiver).not.toHaveBeenCalled();
      handOffSceneVersion("s1", { from: 1, to: 2, unplacedBeatsDoc: "[" });
      expect(receiver).toHaveBeenCalledOnce();
    } finally {
      off();
    }
  });

  it.each([
    ["置き場が書いた内容と同じ", [beat], JSON.stringify([beat]), 1],
    ["置き場が書いた内容より古い", [], JSON.stringify([beat]), 0],
    ["書いた列が読めない", [], "{", 0],
    [
      "読込みで直した箇条書きを、DB の列のまま運ぶ書き手",
      [listBeat],
      JSON.stringify([listBeat]),
      1,
    ],
  ])("%s：受け手を呼ぶ回数", (_name, stored, doc, calls) => {
    useUnplacedBeatsStore.getState().setBeats("s1", stored, "load");
    const receiver = vi.fn();
    const off = onSceneVersionHandoff("s1", receiver);

    handOffSceneVersion("s1", { from: 1, to: 2, unplacedBeatsDoc: doc });

    expect(receiver).toHaveBeenCalledTimes(calls);
    off();
  });
});

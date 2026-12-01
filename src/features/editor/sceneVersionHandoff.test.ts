import { afterEach, describe, expect, it, vi } from "vitest";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import {
  handOffSceneVersion,
  onSceneVersionHandoff,
} from "./sceneVersionHandoff";

const beat = {
  id: "b1",
  beatType: "free" as const,
  pov: null,
  collapsed: false,
  content: [{ type: "text", text: "x" }],
};

describe("handOffSceneVersion", () => {
  afterEach(() => useUnplacedBeatsStore.getState().resetForProject());

  it.each([
    ["置き場が書いた内容と同じ", [beat], JSON.stringify([beat]), 1],
    ["置き場が書いた内容より古い", [], JSON.stringify([beat]), 0],
    ["書いた列が読めない", [], "{", 0],
  ])("%s：受け手を呼ぶ回数", (_name, stored, doc, calls) => {
    useUnplacedBeatsStore.getState().setBeats("s1", stored, "load");
    const receiver = vi.fn();
    const off = onSceneVersionHandoff("s1", receiver);

    handOffSceneVersion("s1", { from: 1, to: 2, unplacedBeatsDoc: doc });

    expect(receiver).toHaveBeenCalledTimes(calls);
    off();
  });
});

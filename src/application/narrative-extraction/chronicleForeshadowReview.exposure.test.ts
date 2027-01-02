import { describe, expect, it } from "vitest";
import type { TreeNodeData } from "@/features/tree/treeStore";
import {
  foreshadowIntentForAi,
  hiddenNotesOf,
  noteExposureChangedSince,
} from "./chronicleForeshadowReview";

const note = (id: string, contextMode: string, updatedAt: number) =>
  ({ id, nodeType: "note", contextMode, updatedAt }) as unknown as TreeNodeData;
const scene = (id: string) =>
  ({
    id,
    nodeType: "scene",
    contextMode: null,
    updatedAt: 1,
  }) as unknown as TreeNodeData;
const notPending = () => false;

describe("チャットの年表の伏線の見直し：送る直前の隠し方の確認", () => {
  it("除外の保留があれば送らない", () => {
    const nodes = [note("n1", "mentioned", 1)];
    expect(
      noteExposureChangedSince(new Map(), nodes, (id) => id === "n1"),
    ).toBe(true);
  });

  it("読んだ後に隠されたノートがあれば送らない", () => {
    expect(
      noteExposureChangedSince(
        new Map(),
        [note("n1", "hidden", 1)],
        notPending,
      ),
    ).toBe(true);
  });

  it("読んだ時と同じ隠し方で更新も無ければ送る", () => {
    const nodes = [note("n1", "hidden", 5)];
    expect(
      noteExposureChangedSince(hiddenNotesOf(nodes), nodes, notPending),
    ).toBe(false);
  });

  it("読んだ後に隠しノートが更新されたら送らない", () => {
    const before = hiddenNotesOf([note("n1", "hidden", 5)]);
    expect(
      noteExposureChangedSince(before, [note("n1", "hidden", 6)], notPending),
    ).toBe(true);
  });

  it("隠していないノートと場面だけなら送る", () => {
    expect(
      noteExposureChangedSince(
        new Map(),
        [note("n1", "mentioned", 1), scene("s1")],
        notPending,
      ),
    ).toBe(false);
  });
});

describe("既存の伏線の意図を AI に渡す形にする", () => {
  it("公開していない名前を、意図から AI に渡さない", async () => {
    const intent =
      '<p>結び目は <span data-type="mention" data-label="秘密の名前" data-id="c9">秘密の名前</span> の役だ</p>';
    expect(await foreshadowIntentForAi(intent)).not.toContain("秘密の名前");
  });
});

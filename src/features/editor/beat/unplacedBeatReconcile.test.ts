import { describe, expect, it } from "vitest";
import { reconcileUnplacedBeats } from "./unplacedBeatReconcile";
import type { UnplacedBeat } from "./unplacedBeatsStore";

function beat(id: string, text = "元"): UnplacedBeat {
  return {
    id,
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [{ type: "text", text }],
  };
}

describe("reconcileUnplacedBeats", () => {
  it("同じ列はすべて same で、列の順が違っても id 順に返す", () => {
    const a = beat("a");
    const b = beat("b");
    const list = [b, a];
    const expected = [
      { id: "a", kind: "same", mine: a, saved: a },
      { id: "b", kind: "same", mine: b, saved: b },
    ];
    expect(reconcileUnplacedBeats(list, list, list)).toEqual(expected);
    expect(reconcileUnplacedBeats(list, [a, b], list)).toEqual(expected);
    expect(list).toEqual([b, a]);
  });

  it("各 id で片側の変更、異なる変更、同じ変更を区別する", () => {
    const base = [beat("a"), beat("b"), beat("c"), beat("d")];
    const mine = [
      beat("a", "手元"),
      beat("b"),
      beat("c", "手元"),
      beat("d", "新"),
    ];
    const saved = [
      beat("a"),
      beat("b", "保存"),
      beat("c", "保存"),
      beat("d", "新"),
    ];
    expect(reconcileUnplacedBeats(base, mine, saved)).toEqual([
      { id: "a", kind: "mineOnly", mine: mine[0], saved: saved[0] },
      { id: "b", kind: "savedOnly", mine: mine[1], saved: saved[1] },
      { id: "c", kind: "both", mine: mine[2], saved: saved[2] },
      { id: "d", kind: "same", mine: mine[3], saved: saved[3] },
    ]);
  });

  it("基点不明なら片側にしかない id も含め、違うものはすべて both", () => {
    const mine = [beat("a"), beat("b"), beat("d")];
    const saved = [beat("b", "保存"), beat("c"), beat("d")];
    expect(reconcileUnplacedBeats(null, mine, saved)).toEqual([
      { id: "a", kind: "both", mine: mine[0], saved: null },
      { id: "b", kind: "both", mine: mine[1], saved: saved[0] },
      { id: "c", kind: "both", mine: null, saved: saved[1] },
      { id: "d", kind: "same", mine: mine[2], saved: saved[2] },
    ]);
  });

  const a = beat("a");
  const edited = beat("a", "変更");
  it.each([
    { base: [], mine: a, saved: null, kind: "mineOnly" },
    { base: [], mine: null, saved: a, kind: "savedOnly" },
    { base: [], mine: a, saved: edited, kind: "both" },
    { base: [a], mine: null, saved: a, kind: "mineOnly" },
    { base: [a], mine: a, saved: null, kind: "savedOnly" },
    { base: [a], mine: null, saved: edited, kind: "both" },
    { base: [a], mine: edited, saved: null, kind: "both" },
    { base: [a], mine: null, saved: null, kind: "same" },
  ])("追加・削除の突き合わせ #%# → $kind", ({ base, mine, saved, kind }) => {
    expect(
      reconcileUnplacedBeats(base, mine ? [mine] : [], saved ? [saved] : []),
    ).toEqual([{ id: "a", kind, mine, saved }]);
  });

  it.each<[string, UnplacedBeat]>([
    ["content.text", edited],
    ["beatType", { ...a, beatType: "dialogue" }],
    ["pov", { ...a, pov: "p1" }],
    ["collapsed", { ...a, collapsed: true }],
  ])("両側が基点から変わり、%s だけが違う場合も both", (_, saved) => {
    const rows = reconcileUnplacedBeats([beat("a", "基点")], [a], [saved]);
    expect(rows[0].kind).toBe("both");
  });

  it("content 内のオブジェクトのキー順は無視し、ノードの順は区別する", () => {
    const node = { type: "mention", attrs: { id: "1", label: "A" } };
    const text = { type: "text", text: "後" };
    const mine = { ...a, content: [node, text] };
    const saved = {
      ...a,
      content: [{ attrs: { label: "A", id: "1" }, type: "mention" }, text],
    };
    const reversed = { ...a, content: [text, node] };
    expect(reconcileUnplacedBeats(null, [mine], [saved])[0].kind).toBe("same");
    expect(reconcileUnplacedBeats(null, [mine], [reversed])[0].kind).toBe(
      "both",
    );
  });
});

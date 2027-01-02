import type { JSONContent } from "@tiptap/core";
import { assert, expect, it, vi } from "vitest";
import { reconcileUnplacedBeats } from "../beat/unplacedBeatReconcile";
import type { UnplacedBeat } from "../beat/unplacedBeatsStore";
import { reconcileSceneBody } from "../document/sceneBodyReconcile";
import {
  assembleMerge,
  InvalidUnplacedBeatsError,
  linkBeatMoves,
  type LinkedMerge,
  type MergeChoice,
} from "./linkBeatMoves";

const p = (text: string) => ({
  type: "paragraph",
  content: [{ type: "text", text }],
});
const beat = (id = "x", text = "元"): UnplacedBeat => ({
  id,
  beatType: "free",
  pov: null,
  collapsed: false,
  content: p(text).content,
});
const placed = (id = "x", text = "元") => ({
  type: "sceneBeat",
  attrs: { id },
  content: p(text).content,
});
const prose = (text = "文", beatId: string | null = "x") => ({
  type: "generatedProseBlock",
  attrs: { beatId },
  content: [p(text)],
});
const a = p("A"),
  z = p("Z"),
  x = placed(),
  g = prose();
const scene = (body: JSONContent[] = [], beats: UnplacedBeat[] = []) => ({
  body,
  beats,
});
type Scene = ReturnType<typeof scene>;
const doc = (s: Scene) => JSON.stringify({ type: "doc", content: s.body });
function link(base: Scene | null, mine: Scene, saved: Scene) {
  return linkBeatMoves({
    base,
    bodyRows: reconcileSceneBody(base && doc(base), doc(mine), doc(saved)),
    beatRows: reconcileUnplacedBeats(
      base && base.beats,
      mine.beats,
      saved.beats,
    ),
    mineBeats: mine.beats,
    savedBeats: saved.beats,
  });
}
function all(linked: LinkedMerge, choice: MergeChoice) {
  return Object.fromEntries(linked.units.map(({ id }) => [id, choice]));
}
function assemble(linked: LinkedMerge, choice: MergeChoice) {
  return assembleMerge(linked, all(linked, choice), () => "新");
}
function defaults(linked: LinkedMerge) {
  const choices = all(linked, "useMine");
  for (const u of linked.units) {
    if (u.kind === "savedOnly") choices[u.id] = "useSaved";
    if (u.choices.includes("keepBoth")) choices[u.id] = "keepBoth";
  }
  return assembleMerge(linked, choices, () => "新");
}
function eachChoice(
  linked: LinkedMerge,
  check: (s: Scene, choices: Record<string, MergeChoice>) => void,
) {
  const choices: Record<string, MergeChoice> = {};
  function visit(i: number) {
    const unit = linked.units[i];
    if (!unit)
      return check(
        assembleMerge(linked, choices, () => "新"),
        choices,
      );
    for (const choice of unit.choices) {
      choices[unit.id] = choice;
      visit(i + 1);
    }
  }
  visit(0);
}

function variants(end: JSONContent[], side: string) {
  const scenes: Scene[] = [];
  for (const n of side ? [0, 1, 2] : [0]) {
    const tail = [...end, ...[p(side + 1), p(side + 2)].slice(0, n)];
    scenes.push(scene([a, ...tail]));
    for (const text of side ? ["元", side] : ["元"]) {
      scenes.push(scene([a, ...tail], [beat("x", text)]));
      for (const generated of side ? [[], [g], [prose(side)]] : [[], [g]]) {
        scenes.push(scene([a, placed("x", text), ...generated, ...tail]));
      }
    }
  }
  return scenes;
}
const hasBeat = (s: Scene) =>
  s.beats.length > 0 || s.body.some((node) => node.type === "sceneBeat");

it("総当たり：全選択で番号の個数・各側の順・生成文の位置を保ち、片側の全選択は元に戻る", () => {
  let inputs = 0;
  for (const end of [[], [z]]) {
    for (const base of [null, ...variants(end, "")]) {
      for (const mine of variants(end, "私")) {
        for (const saved of variants(end, "外")) {
          if (!(base && hasBeat(base)) && !hasBeat(mine) && !hasBeat(saved))
            continue;
          inputs++;
          const linked = link(base, mine, saved);
          assert.deepEqual(assemble(linked, "useMine"), mine);
          assert.deepEqual(assemble(linked, "useSaved"), saved);
          const unit = linked.units.find((u) =>
            u.places.some((place) => place.kind === "beat"),
          );
          const sides = (["mine", "saved"] as const).map((key) =>
            linked.bodyRows.map((row) => row[key]),
          );
          eachChoice(linked, ({ body, beats }, choices) => {
            const selected =
              unit && choices[unit.id] === "useSaved" ? saved : mine;
            const count =
              body.filter((b) => b.attrs?.id === "x").length +
              beats.filter((b) => b.id === "x").length;
            assert.equal(count, Number(hasBeat(selected)));
            for (const side of sides) {
              let last = -1;
              for (const block of body) {
                const index = side.indexOf(block);
                if (index < 0) continue;
                if (index <= last) assert.fail("採った側の本文順が崩れた");
                last = index;
              }
            }
            const generated = body.findIndex(
              (block) => block.type === "generatedProseBlock",
            );
            if (generated >= 0)
              assert.equal(body[generated - 1]?.attrs?.id, "x");
          });
        }
      }
    }
  }
  expect(inputs).toBe(7254);
}, 120_000); // CPU だけを使う総当たり。混んだ機械では 30s を超えるので、この試験は 120s にする

it("未配置の並べ替えだけでも全選択の側に戻り、混在時はこの画面の順を優先する", () => {
  const mine = scene([], [beat("b"), beat("a"), beat("c")]);
  const saved = scene([], [beat("c"), beat("a"), beat("b")]);
  const linked = link(mine, mine, saved);
  expect(assemble(linked, "useMine")).toEqual(mine);
  expect(assemble(linked, "useSaved")).toEqual(saved);
  const choices = all(linked, "useSaved");
  choices[linked.units[0].id] = "useMine";
  expect(assembleMerge(linked, choices, () => "新")).toEqual(mine);
});

it("未配置の写しは各元の直後、保存側だけのものは末尾に保存側の順で足す", () => {
  const mine = scene([], [beat("b"), beat("a")]);
  const saved = scene(
    [],
    [beat("d"), beat("a", "外"), beat("c"), beat("b", "外")],
  );
  const linked = link(scene(), mine, saved);
  expect(assemble(linked, "useMine")).toEqual(mine);
  expect(assemble(linked, "useSaved")).toEqual(saved);
  const choices = all(linked, "useSaved");
  for (const u of linked.units)
    if (u.kind === "both") choices[u.id] = "keepBoth";
  let n = 0;
  const newId = vi.fn(() => `新${++n}`);
  const { beats } = assembleMerge(linked, choices, newId);
  expect(beats).toEqual([
    beat("b"),
    beat("新1", "外"),
    beat("a"),
    beat("新2", "外"),
    beat("d"),
    beat("c"),
  ]);
  expect(newId).toHaveBeenCalledTimes(2);
  expect(beats[0]).toBe(mine.beats[0]);
  expect(beats[4]).toBe(saved.beats[0]);
});

it("取り外しと本文の編集を一択にし、同じビートを重ねない", () => {
  const linked = link(
    scene([x]),
    scene([], [beat()]),
    scene([placed("x", "外")]),
  );
  expect(linked.units).toHaveLength(1);
  expect(linked.units[0]).toMatchObject({
    kind: "both",
    choices: ["useMine", "useSaved"],
  });
  expect(assemble(linked, "useSaved").body[0]).toBe(linked.bodyRows[0].saved);
});

it("同じ末尾に追加された段落とビートを分け、両方を残す", () => {
  const base = scene([a], [beat()]);
  const linked = link(base, scene([a, z], base.beats), scene([a, x]));
  expect(defaults(linked)).toEqual(scene([a, z, x]));
});

it("本文内の移動、移動と編集、取り外しと削除を区別する", () => {
  // LCS の同点で隣の段落が移動扱いにならないように、段落を二つずつまたぐ。
  const before = [a, p("B")],
    after = [p("Y"), z];
  const base = scene([...before, x, ...after]);
  const left = scene([x, ...before, ...after]),
    right = scene([...before, ...after, x]);
  const kind = (m: Scene, s: Scene) =>
    link(base, m, s).units.find((u) => u.places.length)?.kind;
  expect(kind(left, base)).toBe("mineOnly");
  expect(kind(base, right)).toBe("savedOnly");
  expect(kind(left, right)).toBe("both");
  expect(kind(left, scene([...before, placed("x", "外"), ...after]))).toBe(
    "both",
  );
  expect(
    kind(scene([...before, ...after], [beat()]), scene([...before, ...after])),
  ).toBe("both");
});

it("基点の番号と合わない段落を追加として分類し直す", () => {
  const linked = link(scene([a, x]), scene([a, z], [beat()]), scene([a]));
  expect(linked.bodyRows[1]).toMatchObject({
    kind: "mineOnly",
    base: null,
    mine: z,
  });
});

it("番号なしの生成文は別々に残す", () => {
  const first = prose("1", null),
    second = prose("2", null);
  const m = prose("私", null),
    s = prose("外", null);
  const linked = link(
    scene([first, second]),
    scene([m, second]),
    scene([first, s]),
  );
  expect(linked.units).toHaveLength(2);
  expect(defaults(linked).body).toEqual([m, s]);
});

it("取り外しと生成文の編集、親ごとの移動と編集では、必ず親の直後に残すか両方外す", () => {
  const base = scene([x, g, a, z]);
  const edit = scene([x, prose("編集"), a, z]);
  for (const linked of [
    link(base, scene([a, z], [beat()]), edit),
    link(base, edit, scene([a, z, x, g])),
  ]) {
    eachChoice(linked, ({ body }) => {
      const index = body.findIndex((b) => b.type === "generatedProseBlock");
      if (index >= 0) expect(body[index - 1]).toEqual(x);
      else expect(body).not.toContainEqual(x);
    });
  }
});

it("引用の中の複数の番号から行をつなぎ、置き場所を番号ごとに示す", () => {
  const quote = (...content: JSONContent[]) => ({
    type: "blockquote",
    content,
  });
  const y = placed("y");
  const base = scene([quote(x, y)]);
  const linked = link(base, scene([quote(y)], [beat()]), base);
  expect(linked.units).toHaveLength(1);
  expect(linked.units[0].places).toEqual(
    expect.arrayContaining([
      {
        kind: "beat",
        number: "x",
        base: "body",
        mine: "unplaced",
        saved: "body",
      },
      { kind: "beat", number: "y", base: "body", mine: "body", saved: "body" },
    ]),
  );
});

it("本文に重複や未配置との重なりがあっても個数は変えず、置き場所は本文とする", () => {
  const mine = scene([x, x], [beat()]);
  const linked = link(null, mine, scene([x]));
  expect(linked.units[0].places[0]).toMatchObject({ base: null, mine: "body" });
  expect(assemble(linked, "useMine")).toEqual(mine);
});

it.each([{ content: null }, { content: undefined }, { content: [] }])(
  "未配置の content が $content でも変えない",
  ({ content }) => {
    const b = { ...beat(), content } as UnplacedBeat;
    const linked = link(null, scene([x]), scene([], [b]));
    expect(assemble(linked, "useSaved").beats[0]).toBe(b);
    expect(b.content).toBe(content);
  },
);

it("基点・左右の未配置に番号なしや重複があれば拒む", () => {
  for (const beats of [
    [beat("")],
    [{ ...beat(), id: undefined } as unknown as UnplacedBeat],
    [beat(), beat()],
  ]) {
    const bad = scene([], beats);
    expect(() => link(bad, scene(), scene())).toThrow(
      InvalidUnplacedBeatsError,
    );
    expect(() => link(null, bad, scene())).toThrow(InvalidUnplacedBeatsError);
    expect(() => link(null, scene(), bad)).toThrow(InvalidUnplacedBeatsError);
  }
});

it("same を含めて選択なしと許されない選択を拒む", () => {
  const linked = link(null, scene([x]), scene([x]));
  expect(() => assembleMerge(linked, {}, () => "新")).toThrow();
  expect(() => assemble(linked, "keepBoth")).toThrow();
});

it("両方残すのは番号なしの通常の本文か、左右とも未配置の競合だけ", () => {
  const choices = (m: Scene, s: Scene) =>
    link(scene([x]), m, s).units[0].choices;
  const two = ["useMine", "useSaved"],
    three = [...two, "keepBoth"];
  expect(choices(scene([a]), scene([z]))).toEqual(three);
  expect(choices(scene([], [beat()]), scene([], [beat("x", "外")]))).toEqual(
    three,
  );
  expect(choices(scene([placed("x", "私")]), scene())).toEqual(two);
  expect(
    choices(scene([placed("x", "私")]), scene([placed("x", "外")])),
  ).toEqual(two);
  expect(
    choices(scene([prose("私", null)]), scene([prose("外", null)])),
  ).toEqual(two);
});

it("親が同じ行なら生成文と独立に選べ、番号の種類も区別する", () => {
  const linked = link(
    scene([x, g]),
    scene([placed("x", "私"), g]),
    scene([x, prose("外")]),
  );
  expect(linked.units.map((u) => u.places[0].kind)).toEqual([
    "beat",
    "generated",
  ]);
  expect(defaults(linked).body).toEqual([placed("x", "私"), prose("外")]);
});

it("追加区間はこの画面から並べ、生成文は親の直後に戻す", () => {
  const mine = [p("私1"), p("私2")],
    saved = [p("外1"), p("外2")];
  expect(
    assemble(link(null, scene(mine), scene(saved)), "keepBoth").body,
  ).toEqual([mine[0], saved[0], mine[1], saved[1]]);
  expect(defaults(link(scene(), scene(mine), scene(saved))).body).toEqual([
    ...mine,
    ...saved,
  ]);
  expect(
    defaults(
      link(scene([a, x]), scene([a, x, ...mine]), scene([a, x, g, saved[0]])),
    ).body,
  ).toEqual([a, x, g, ...mine, saved[0]]);
  expect(
    defaults(
      link(
        scene([a, x, z]),
        scene([a, ...mine, z], [beat()]),
        scene([a, ...saved, x, z]),
      ),
    ).body,
  ).toEqual([a, ...mine, ...saved, z]);
});

it("生成文は、親の本文が書き換わり保存側で段落が前に入っても、親の直後に残る", () => {
  const base = scene([x, g, a]);
  const mine = scene([placed("x", "書換え"), g, a]);
  const saved = scene([p("外"), g, a], [beat("x")]);
  const linked = link(base, mine, saved);
  assert.deepEqual(assemble(linked, "useMine"), mine);
  assert.deepEqual(assemble(linked, "useSaved"), saved);
  expect(defaults(linked).body).toEqual([placed("x", "書換え"), g, p("外"), a]);
});

it("同じ内容の unit は出現順で id を分け、同じ入力からは同じ id を得る", () => {
  const ids = () =>
    link(null, scene([a, a]), scene([a, a])).units.map(({ id }) => id);
  const first = ids();
  expect(first).toHaveLength(2);
  expect(new Set(first).size).toBe(2);
  expect(ids()).toEqual(first);
});

it("旧い入力の選択は、行が消えて別の行が増えた入力では拒む", () => {
  const before = link(null, scene([a, p("私1")]), scene([a]));
  const after = link(null, scene([a]), scene([a, p("外1")]));
  expect(() =>
    assembleMerge(after, all(before, "useMine"), () => "新"),
  ).toThrow("Invalid merge choice");
});

it("今の unit に無い鍵が選択に含まれていれば拒む", () => {
  const linked = link(null, scene([a]), scene([a]));
  expect(() =>
    assembleMerge(
      linked,
      { ...all(linked, "useMine"), stale: "useMine" },
      () => "新",
    ),
  ).toThrow("Invalid merge choice");
});

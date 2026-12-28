import { describe, expect, it } from "vitest";
import {
  parseChatFigureInput,
  parseStoredChatFigure,
  type ChatFigure,
} from "./chatFigure.js";

const a = { key: "a", name: "甲" };
const b = { key: "b", name: "乙" };
const edge = {
  from: "a",
  to: "b",
  label: "師匠",
  direction: "forward",
} as const;
const input = { title: "関係", nodes: [a, b], edges: [edge], note: "注" };
const stored: ChatFigure = {
  ...input,
  version: 1,
  kind: "relation",
  nodes: input.nodes.map((node) => ({ ...node, codexId: null })),
};
const resolve = (id: string) => (id === "1" ? { name: "現在の甲" } : null);

function rejectBoth(value: unknown) {
  expect(parseChatFigureInput(value, resolve)).toEqual({
    ok: false,
    reason: expect.stringMatching(/\S/u),
  });
  expect(parseStoredChatFigure(value)).toBeNull();
}

describe("parseChatFigureInput", () => {
  it("番号がなければ null にし、AI の codexId や未知の欄を写さない", () => {
    const extra = {
      ...input,
      version: 5,
      nodes: [{ ...a, codexId: "1" }, b],
      edges: [{ ...edge, registered: true }],
      html: "ignored",
    };
    expect(parseChatFigureInput(extra, resolve)).toStrictEqual({
      ok: true,
      figure: stored,
      fixes: [],
    });
  });

  it("番号から引いた名前を控えにして、省略した note は null にする", () => {
    const value = {
      title: input.title,
      nodes: [{ ...a, id: "1" }, b],
      edges: [edge],
    };
    expect(parseChatFigureInput(value, resolve)).toStrictEqual({
      ok: true,
      figure: {
        ...stored,
        nodes: [{ key: "a", name: "現在の甲", codexId: "1" }, stored.nodes[1]],
        note: null,
      },
      fixes: [],
    });
  });

  it("不在・除外を区別せず名前や番号を理由に出さない", () => {
    const parse = (id: string) =>
      parseChatFigureInput({ ...input, nodes: [{ ...a, id }, b] }, resolve);
    const result = parse("missing");
    expect(result).toEqual(parse("hidden"));
    expect(result).toEqual({
      ok: false,
      reason: expect.not.stringMatching(/missing|hidden|甲/u),
    });
  });

  it.each([null, 1, "", "x\n", "\ud800"])("不正な id %j を解決しない", (id) => {
    expect(
      parseChatFigureInput({ ...input, nodes: [{ ...a, id }, b] }, () => a).ok,
    ).toBe(false);
  });

  it("入力の note は省略か文字列、記録では null も受け付ける", () => {
    const value = { ...stored, note: null };
    expect(parseChatFigureInput(value, resolve).ok).toBe(false);
    expect(parseStoredChatFigure(value)).toEqual(value);
  });

  it("解決前後とも名前を検査し、解決中の例外を返さない", () => {
    const value = { ...input, nodes: [{ ...a, id: "1" }, b] };
    for (const name of ["😀".repeat(101), "\n", "\udfff"]) {
      expect(parseChatFigureInput(value, () => ({ name })).ok).toBe(false);
      expect(
        parseChatFigureInput(
          { ...input, nodes: [{ ...a, name, id: "1" }, b] },
          resolve,
        ).ok,
      ).toBe(false);
    }
    expect(
      parseChatFigureInput(value, () => {
        throw Error("hidden");
      }),
    ).toMatchObject({ ok: false });
  });

  it("完全に同じ線だけをまとめ、初出順を保ち直したことを返す", () => {
    const unique = [
      edge,
      { ...edge, from: "b", to: "a" },
      { ...edge, label: "親" },
      { ...edge, direction: "none" },
    ];
    const edges = [...unique, edge, { ...edge }];
    const result = parseChatFigureInput({ ...input, edges }, resolve);
    expect(result).toMatchObject({ ok: true, figure: { edges: unique } });
    if (result.ok) expect(result.fixes[0]).toMatch(/\S/u);
    expect(parseStoredChatFigure({ ...stored, edges })).toBeNull();
  });
});

describe("parseStoredChatFigure", () => {
  it("控えの名前をそのまま使い、既知の欄だけを新しい図に写す", () => {
    const nodes = [{ ...a, codexId: "1" }, stored.nodes[1]];
    const value = {
      ...stored,
      nodes: [{ ...nodes[0], id: "2" }, nodes[1]],
      edges: [{ ...edge, extra: true }],
      extra: true,
    };
    expect(parseStoredChatFigure(value)).toStrictEqual({ ...stored, nodes });
  });

  it.each([
    { version: 2 },
    { kind: "other" },
    { note: undefined },
    { note: 1 },
    { nodes: [a, stored.nodes[1]] },
    ...[1, "", "bad\r", "\ud800"].map((codexId) => ({
      nodes: [{ ...a, codexId }, stored.nodes[1]],
    })),
  ])("保存形式の欠損・異常を拒む: %j", (patch) => {
    expect(parseStoredChatFigure({ ...stored, ...patch })).toBeNull();
  });
});

describe("入力と記録に共通の検査", () => {
  it.each([
    ["題", 60, (s: string) => ({ title: s })],
    ["注", 200, (s: string) => ({ note: s })],
    [
      "名前",
      100,
      (s: string) => ({
        nodes: [{ ...stored.nodes[0], name: s }, stored.nodes[1]],
      }),
    ],
    [
      "key",
      40,
      (s: string) => ({
        nodes: [{ ...stored.nodes[0], key: s }, stored.nodes[1]],
        edges: [{ ...edge, from: s }],
      }),
    ],
    ["label", 40, (s: string) => ({ edges: [{ ...edge, label: s }] })],
  ] as const)(
    "%s は code point で上限まで。単独サロゲートと制御文字は禁止",
    (_, max, patch) => {
      const limit = "😀".repeat(max);
      const value = { ...stored, ...patch(limit) };
      expect(parseChatFigureInput(value, resolve).ok).toBe(true);
      expect(parseStoredChatFigure(value)).toEqual(value);
      for (const s of [
        limit + "a",
        "a\ud800",
        "\udfff",
        "a\nb",
        "a\t",
        "a\u0000",
        "a\u0085",
      ]) {
        rejectBoth({ ...stored, ...patch(s) });
      }
    },
  );

  it("項目40、線60まで。重複を直す前に上限を見る", () => {
    const nodes = [
      ...stored.nodes,
      ...Array.from({ length: 38 }, (_, i) => ({
        ...a,
        key: String(i),
        codexId: null,
      })),
    ];
    const edges = Array.from({ length: 60 }, (_, i) => ({
      ...edge,
      label: String(i),
    }));
    const value = { ...stored, nodes, edges };
    expect(parseChatFigureInput(value, resolve).ok).toBe(true);
    expect(parseStoredChatFigure(value)).toEqual(value);
    rejectBoth({
      ...value,
      nodes: [...nodes, { ...a, key: "z", codexId: null }],
    });
    rejectBoth({ ...value, edges: [...edges, edges[0]] });
  });

  it.each([
    { nodes: [stored.nodes[0], stored.nodes[0]], edges: [] },
    { edges: [{ ...edge, from: "missing" }] },
    { edges: [{ ...edge, to: "missing" }] },
    { edges: [{ ...edge, direction: "reverse" }] },
    { edges: [{ ...edge, label: 1 }] },
    { edges: [null] },
    { nodes: [null] },
    { title: 1 },
    { note: [] },
    { edges: {} },
    { nodes: "x" },
    { nodes: [{ ...stored.nodes[0], name: 1 }, stored.nodes[1]] },
    { nodes: [{ ...stored.nodes[0], key: 1 }], edges: [] },
  ])("重複 key・存在しない端・形の違いを拒む: %j", (patch) => {
    rejectBoth({ ...stored, ...patch });
  });

  it("巨大な配列、循環、投げる getter や proxy でも失敗を返す", () => {
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    const huge = new Array(2 ** 32 - 1);
    const throwing = {
      ...stored,
      get title() {
        throw Error();
      },
    };
    const proxy = new Proxy(stored, {
      getOwnPropertyDescriptor() {
        throw Error();
      },
      get() {
        throw Error();
      },
    });
    for (const value of [
      null,
      [],
      0,
      { ...stored, nodes: huge },
      { ...stored, edges: huge },
      { ...stored, nodes: cyclic },
      throwing,
      proxy,
    ])
      rejectBoth(value);
  });

  it("固定した乱数で欄を壊しても、失敗か検査済みの図だけを返す", () => {
    let seed = 725;
    const pick = <T>(items: T[]) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return items[Math.floor((seed / 2 ** 32) * items.length)];
    };
    const long = "😀".repeat(201);
    const replacements = [
      null,
      undefined,
      false,
      42,
      [],
      {},
      "\ud800",
      "a\n",
      long,
      Symbol(),
      1n,
    ];
    for (let i = 0; i < 1000; i++) {
      const value = structuredClone(stored);
      const target = pick([value, ...value.nodes, ...value.edges]);
      const field = pick([...Object.keys(target), "extra"]);
      const replacement = pick([...replacements, value]);
      Object.assign(target, { [field]: replacement });
      const noEdges = field === "edges" && Array.isArray(replacement);
      const result = parseChatFigureInput(value, resolve);
      if (result.ok)
        expect(result.figure).toStrictEqual(noEdges ? value : stored);
      else expect(result.reason).toMatch(/\S/u);

      // 空の線一覧、注記の null、字数上限のない番号は保存形式として有効。
      const validChange =
        noEdges ||
        (field === "note" && replacement === null) ||
        (field === "codexId" && replacement === long);
      const figure = parseStoredChatFigure(value);
      if (validChange) expect(figure).toStrictEqual(value);
      else if (figure !== null) expect(figure).toStrictEqual(stored);
    }
  });
});

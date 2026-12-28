import { describe, expect, expectTypeOf, it, vi } from "vitest";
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
const resolve = (id: string) =>
  id === "1" ? { id: "canonical", name: "現在の甲" } : null;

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

  it("同期で解決した正規の番号と名前を控えにし、省略した note は null にする", () => {
    expectTypeOf<
      Parameters<typeof parseChatFigureInput>[1]
    >().returns.toEqualTypeOf<{ id: string; name: string } | null>();
    const value = {
      title: input.title,
      nodes: [{ ...a, id: "1" }, b],
      edges: [edge],
    };
    expect(parseChatFigureInput(value, resolve)).toStrictEqual({
      ok: true,
      figure: {
        ...stored,
        nodes: [
          { key: "a", name: "現在の甲", codexId: "canonical" },
          stored.nodes[1],
        ],
        note: null,
      },
      fixes: [],
    });
  });

  it("不在・除外・別作品はすべて解決結果が null で、理由を区別しない", () => {
    const parse = (id: string) =>
      parseChatFigureInput({ ...input, nodes: [{ ...a, id }, b] }, resolve);
    const result = parse("missing");
    expect(result).toEqual(parse("hidden"));
    expect(result).toEqual(parse("other-project"));
    expect(result).toEqual({
      ok: false,
      reason: expect.not.stringMatching(/missing|hidden|other-project|甲/u),
    });
  });

  it.each([null, ""])("入力の id と note の %j は省略と同じ", (empty) => {
    const lookup = vi.fn(resolve);
    const value = { ...input, note: empty, nodes: [{ ...a, id: empty }, b] };
    expect(parseChatFigureInput(value, lookup)).toStrictEqual({
      ok: true,
      figure: { ...stored, note: null },
      fixes: [],
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("番号は入力・解決結果・記録とも100字までの1行に限る", () => {
    const limit = "😀".repeat(100);
    const value = { ...input, nodes: [{ ...a, id: limit }, b] };
    const saved = {
      ...stored,
      nodes: [{ ...a, codexId: limit }, stored.nodes[1]],
    };
    const lookup = vi.fn((id: string) => ({ id, name: a.name }));
    expect(parseChatFigureInput(value, lookup)).toMatchObject({
      ok: true,
      figure: saved,
    });
    expect(parseStoredChatFigure(saved)).toStrictEqual(saved);
    lookup.mockClear();
    for (const id of [
      1,
      undefined,
      " ",
      "x\n",
      "x\r",
      "x\u2028",
      "x\u2029",
      "\ud800",
      limit + "x",
    ]) {
      expect(
        parseChatFigureInput({ ...input, nodes: [{ ...a, id }, b] }, lookup).ok,
      ).toBe(false);
      expect(
        parseStoredChatFigure({
          ...stored,
          nodes: [{ ...a, codexId: id }, stored.nodes[1]],
        }),
      ).toBeNull();
      if (typeof id === "string") {
        expect(
          parseChatFigureInput(value, () => ({ id, name: a.name })).ok,
        ).toBe(false);
      }
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("注記の改行を入力時だけ空白にし、線の修正と合わせて返す", () => {
    const note = "あ\r\nい\rう\nえ\u2028お\u2029か";
    expect(
      parseChatFigureInput({ ...input, note, edges: [edge, edge] }, resolve),
    ).toEqual({
      ok: true,
      figure: { ...stored, note: "あ い う え お か" },
      fixes: [expect.stringMatching(/注記/u), expect.stringMatching(/線/u)],
    });
    expect(parseStoredChatFigure({ ...stored, note })).toBeNull();
  });

  it("作品の名前だけ改行を空白にして100字で切る", () => {
    const prefix = "甲 乙 丙 ";
    const name = "甲\r\n乙\u2028丙\u2029" + "😀".repeat(100);
    const value = { ...input, nodes: [{ ...a, id: "1" }, b] };
    const result = parseChatFigureInput(value, () => ({ id: "1", name }));
    expect(result.ok && result.figure.nodes[0].name).toBe(
      prefix + "😀".repeat(94),
    );
    if (result.ok)
      expect(parseStoredChatFigure(result.figure)).toStrictEqual(result.figure);
  });

  it("解決前後とも名前を検査し、解決中の例外の文面を返さない", () => {
    const value = { ...input, nodes: [{ ...a, id: "1" }, b] };
    for (const name of [
      "\n",
      "\udfff",
      "甲\u202e",
      "\u200d",
      "甲".repeat(100) + "\u200f",
    ]) {
      expect(parseChatFigureInput(value, () => ({ id: "1", name })).ok).toBe(
        false,
      );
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
    ).toEqual({ ok: false, reason: expect.not.stringContaining("hidden") });
  });

  it("向きなしなら両端が逆の線もまとめ、初出順を保つ", () => {
    const unique = [
      edge,
      { ...edge, from: "b", to: "a" },
      { ...edge, label: "親" },
      { ...edge, direction: "none", from: "b", to: "a" },
      { ...edge, direction: "none", label: "親" },
    ];
    const edges = [...unique, { ...edge, direction: "none" }];
    const result = parseChatFigureInput({ ...input, edges }, resolve);
    expect(result).toMatchObject({ ok: true, figure: { edges: unique } });
    if (result.ok) expect(result.fixes[0]).toMatch(/\S/u);
    expect(parseStoredChatFigure({ ...stored, edges })).toBeNull();
    expect(
      parseStoredChatFigure({ ...stored, edges: [edge, edge] }),
    ).toBeNull();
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
    { note: "" },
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
    (field, max, patch) => {
      const limit = "😀".repeat(max);
      const value = { ...stored, ...patch(limit) };
      expect(parseChatFigureInput(value, resolve).ok).toBe(true);
      expect(parseStoredChatFigure(value)).toEqual(value);
      for (const s of [
        limit + "a",
        "a\ud800",
        "\udfff",
        ...(field === "注" ? [] : ["a\nb", "a\u2028b", "a\u2029b"]),
        "a\t",
        "a\u0000",
        "a\u0085",
      ]) {
        rejectBoth({ ...stored, ...patch(s) });
      }
    },
  );

  it("タグ・双方向制御・不可視文字だけの値を拒み、絵文字の連結は保つ", () => {
    for (const code of [
      0xe0000, 0xe0030, 0xe007f, 0x202a, 0x202e, 0x2066, 0x2069, 0x200e, 0x200f,
      0x061c,
    ]) {
      rejectBoth({ ...stored, title: "題" + String.fromCodePoint(code) });
    }
    rejectBoth({ ...stored, title: " \u200b\u200d\ufe0f\u00ad　" });
    const value = { ...stored, title: "👩‍💻" };
    expect(parseChatFigureInput(value, resolve)).toMatchObject({
      ok: true,
      figure: value,
    });
    expect(parseStoredChatFigure(value)).toStrictEqual(value);
  });

  it("継承した欄を受け付けない", () => {
    rejectBoth(Object.create(stored));
    const inheritedId = Object.assign(
      Object.create({ id: "1", codexId: "1" }),
      a,
    );
    rejectBoth({ ...stored, nodes: [inheritedId, stored.nodes[1]] });
    rejectBoth({
      ...stored,
      nodes: [Object.create(stored.nodes[0]), stored.nodes[1]],
    });
    rejectBoth({ ...stored, edges: [Object.create(edge)] });
    rejectBoth(
      Object.assign(Object.create({ note: "注" }), {
        title: input.title,
        nodes: stored.nodes,
        edges: [edge],
      }),
    );
  });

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
    { nodes: [], edges: [] },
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
      const validChange = noEdges || (field === "note" && replacement === null);
      if (result.ok) {
        if (field === "note" && replacement === "a\n")
          expect(result.figure).toStrictEqual({ ...stored, note: "a " });
        else expect(result.figure).toStrictEqual(validChange ? value : stored);
      } else expect(result.reason).toMatch(/\S/u);

      const figure = parseStoredChatFigure(value);
      if (field === "codexId" && replacement === long)
        expect(figure).toBeNull();
      else if (validChange) expect(figure).toStrictEqual(value);
      else if (figure !== null) expect(figure).toStrictEqual(stored);
    }
  });
});

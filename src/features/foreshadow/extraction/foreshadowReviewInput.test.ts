// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parseForeshadowReviewResponse } from "./foreshadowReviewInput";

const version = "foreshadow-review-response@1";
const known = {
  sources: new Map([
    ["S0001", "scene-a"],
    ["S0002", "scene-b"],
    ["S0003", "scene-a"],
  ]),
  existingForeshadowIds: new Set(["f1"]),
  entryIds: new Set(["e1", "e2"]),
};
const first = {
  sourceRef: "S0001",
  quote: "引用1",
  prefix: "前",
  suffix: "後",
};
const second = { sourceRef: "S0002", quote: "引用2" };
const unknown = { sourceRef: "unknown", quote: "引用" };
const stub = { sourceRef: "ev:stub", quote: "引用" };
const setup = { explanation: "仕込み", citations: [first] };
const payoff = { explanation: "回収", citations: [second] };
const link = { setupIndex: 0, payoffIndex: 0 };
const candidate = {
  title: "候補",
  intent: "意図",
  rationale: "理由",
  centralConcern: "関心",
  setups: [setup],
  payoffs: [payoff],
  links: [link],
};
const accepted = {
  ...candidate,
  entryIds: [],
  removedEntryIdCount: 0,
  setups: [{ ...setup, sceneId: "scene-a" }],
  payoffs: [{ ...payoff, sceneId: "scene-b" }],
};

function parse(...candidates: unknown[]) {
  const result = parseForeshadowReviewResponse(
    JSON.stringify({ version, candidates }),
    known,
  );
  if (!result.ok) throw new Error(result.reason);
  return result;
}

function expectRejected(reason: string, ...invalid: unknown[]) {
  expectRejectedIn([], reason, ...invalid);
}

function expectRejectedIn(
  sceneIds: string[],
  reason: string,
  ...invalid: unknown[]
) {
  expect(parse(...invalid, candidate)).toStrictEqual({
    ok: true,
    outcome: "accepted",
    candidates: [accepted],
    dropped: invalid.map((_, index) => ({
      index,
      reason,
      ...(sceneIds[index] && { sceneId: sceneIds[index] }),
    })),
  });
}

describe("parseForeshadowReviewResponse", () => {
  it("落ちた候補の引用だけで場面を一つに決められる時だけ ID を残す", () => {
    const invalid = { ...candidate, title: null };
    expect(
      parse(
        { ...invalid, setups: [payoff] },
        invalid,
        { ...invalid, setups: [{ citations: [unknown] }] },
        { ...candidate, payoffs: [], links: [link] },
      ).dropped,
    ).toEqual([
      { index: 0, reason: "invalid-candidate", sceneId: "scene-b" },
      { index: 1, reason: "invalid-candidate" },
      { index: 2, reason: "invalid-candidate" },
      { index: 3, reason: "invalid-link", sceneId: "scene-a" },
    ]);
  });
  it("候補・仕込み・回収の順と対応番号を保ち、意図と関心を分けて場面を引く", () => {
    const links = [
      { setupIndex: 1, payoffIndex: 0 },
      { setupIndex: 0, payoffIndex: 1 },
    ];
    const other = {
      ...candidate,
      title: "別",
      setups: [payoff, setup],
      payoffs: [setup, payoff],
      links,
    };
    expect(parse(other, candidate)).toStrictEqual({
      ok: true,
      outcome: "accepted",
      candidates: [
        {
          ...other,
          entryIds: [],
          removedEntryIdCount: 0,
          setups: [...accepted.payoffs, ...accepted.setups],
          payoffs: [...accepted.setups, ...accepted.payoffs],
        },
        accepted,
      ],
      dropped: [],
    });
  });

  it("仕込み・回収ごとの種類と重要度、対応の種類を保つ", () => {
    const setupFields = { signalKind: "object-plant", materiality: "major" };
    const payoffFields = {
      signalKind: "object-return",
      materiality: "moderate",
    };
    const links = [{ ...link, bridgeKind: "direct-echo" }];
    const other = { signalKind: "other", materiality: "minor" };
    expect(
      parse({
        ...candidate,
        setups: [
          { ...setup, ...setupFields },
          { ...setup, ...other },
        ],
        payoffs: [{ ...payoff, ...payoffFields }],
        links,
      }).candidates,
    ).toStrictEqual([
      {
        ...accepted,
        setups: [
          { ...accepted.setups[0], ...setupFields },
          { ...accepted.setups[0], ...other },
        ],
        payoffs: [{ ...accepted.payoffs[0], ...payoffFields }],
        links,
      },
    ]);
  });

  it("種類・重要度の欠落や範囲外は不明のまま、候補と有効な欄を残す", () => {
    expect(
      parse(
        candidate,
        {
          ...candidate,
          setups: [
            { ...setup, signalKind: "object-return", materiality: "high" },
          ],
          payoffs: [
            { ...payoff, signalKind: "object-plant", materiality: null },
          ],
          links: [{ ...link, bridgeKind: "dialogue-echo" }],
        },
        {
          ...candidate,
          setups: [{ ...setup, signalKind: null, materiality: "minor" }],
          payoffs: [{ ...payoff, signalKind: "dialogue-echo", materiality: 1 }],
          links: [{ ...link, bridgeKind: [] }],
        },
      ).candidates,
    ).toStrictEqual([
      accepted,
      accepted,
      {
        ...accepted,
        setups: [{ ...accepted.setups[0], materiality: "minor" }],
        payoffs: [{ ...accepted.payoffs[0], signalKind: "dialogue-echo" }],
      },
    ]);
  });

  it("空の列は候補なしとする", () => {
    expect(parse()).toStrictEqual({
      ok: true,
      outcome: "no-candidates",
      candidates: [],
      dropped: [],
    });
  });

  it("未知の出典の候補だけを元の位置で記録する", () => {
    const bad = { ...candidate, setups: [{ ...setup, citations: [unknown] }] };
    expect(parse(candidate, bad, candidate, bad)).toMatchObject({
      candidates: [accepted, accepted],
      dropped: [
        { index: 1, reason: "unknown-source" },
        { index: 3, reason: "unknown-source" },
      ],
    });
  });

  it("未知の既存伏線は拒否し、既知の ID と省略を区別する", () => {
    const ids = { existingForeshadowId: "f1", entryIds: ["e1"] };
    const result = parse(
      { ...candidate, existingForeshadowId: "missing" },
      { ...candidate, ...ids },
      candidate,
    );
    expect(result.dropped).toStrictEqual([
      { index: 0, reason: "unknown-existing-foreshadow" },
    ]);
    expect(result.candidates).toStrictEqual([
      { ...accepted, ...ids },
      accepted,
    ]);
  });

  it("未知の項目だけを重複分も数えて除き、既知の順と重複を保つ", () => {
    expect(
      parse(
        { ...candidate, entryIds: ["e2", "x", "e1", "x", "e2"] },
        { ...candidate, entryIds: ["x"] },
      ).candidates,
    ).toStrictEqual([
      { ...accepted, entryIds: ["e2", "e1", "e2"], removedEntryIdCount: 2 },
      { ...accepted, removedEntryIdCount: 1 },
    ]);
  });

  it.each(["setupIndex", "payoffIndex"])(
    "%s は負・個数以上・小数を拒否する",
    (key) => {
      expectRejected(
        "invalid-link",
        ...[-1, 1, 0.5].map((n) => ({
          ...candidate,
          links: [{ ...link, [key]: n }],
        })),
      );
    },
  );

  it("対応は同じ組の重複だけを拒否する", () => {
    const links = [
      link,
      { ...link, payoffIndex: 1 },
      { ...link, setupIndex: 1 },
    ];
    const valid = {
      ...candidate,
      setups: [setup, setup],
      payoffs: [payoff, payoff],
      links,
    };
    expect(parse(valid).candidates[0].links).toStrictEqual(links);
    expectRejected("invalid-link", { ...valid, links: [...links, link] });
  });

  it.each(["setupIndex", "payoffIndex"])(
    "%s が文字列・null なら形の不正とする",
    (key) => {
      expectRejected(
        "invalid-candidate",
        ...["0", null].map((n) => ({
          ...candidate,
          links: [{ ...link, [key]: n }],
        })),
      );
    },
  );

  it("仕込みだけ・回収だけでも残し、無い側を指す対応は拒否する", () => {
    const setupOnly = { payoffs: [], links: [] };
    const payoffOnly = { setups: [], links: [] };
    expect(
      parse({ ...candidate, ...setupOnly }, { ...candidate, ...payoffOnly })
        .candidates,
    ).toStrictEqual([
      { ...accepted, ...setupOnly },
      { ...accepted, ...payoffOnly },
    ]);
    expectRejectedIn(
      ["scene-a", "scene-b"],
      "invalid-link",
      { ...candidate, payoffs: [] },
      { ...candidate, setups: [] },
    );
  });

  it("仕込みも回収も無ければ拒否する", () => {
    expectRejected("candidate-without-setup-or-payoff", {
      ...candidate,
      setups: [],
      payoffs: [],
      links: [],
    });
  });

  it.each(["setups", "payoffs"])(
    "%s だけにある根拠なし・引用不正・仮根拠・未知の出典を拒否する",
    (key) => {
      const withCitations = (...citations: unknown[]) => ({
        ...candidate,
        [key]: [{ ...setup, citations }],
      });
      expectRejected("no-evidence", withCitations());
      expectRejectedIn(
        key === "payoffs" ? ["scene-a", "scene-a", "scene-a"] : [],
        "invalid-quote",
        withCitations({ sourceRef: "S0001" }),
        withCitations({ ...first, quote: 1 }),
        withCitations({ ...first, quote: "" }),
      );
      expectRejected("placeholder-evidence", withCitations(stub));
      expectRejected("unknown-source", withCitations(unknown));
    },
  );

  it("必須欄の欠落・要素や任意欄の型違いを候補単位で拒否する", () => {
    expectRejected(
      "invalid-candidate",
      null,
      1,
      [],
      ...Object.keys(candidate).map((key) => ({
        ...candidate,
        [key]: undefined,
      })),
      { ...candidate, centralConcern: 1 },
      { ...candidate, existingForeshadowId: null },
      { ...candidate, entryIds: null },
      { ...candidate, entryIds: ["e1", 1] },
      { ...candidate, links: [null] },
      { ...candidate, links: [{ setupIndex: 0 }] },
      { ...candidate, setups: [null] },
      { ...candidate, setups: [{ citations: [first] }] },
      { ...candidate, payoffs: [{ explanation: "回収" }] },
      { ...candidate, payoffs: [{ ...payoff, citations: {} }] },
      ...[
        null,
        { quote: "引用" },
        { ...first, prefix: null },
        { ...first, suffix: null },
      ].map((citation) => ({
        ...candidate,
        setups: [{ ...setup, citations: [citation] }],
      })),
    );
  });

  it("理由は出現順でなく候補全体の優先順で一つだけ記録する", () => {
    const empty = { ...setup, citations: [] };
    const missing = {
      ...candidate,
      setups: [empty],
      payoffs: [{ ...payoff, citations: [unknown] }],
    };
    expectRejected("unknown-source", missing);
    expectRejected("placeholder-evidence", {
      ...missing,
      setups: [{ ...setup, citations: [stub] }],
    });
    expectRejected("unknown-existing-foreshadow", {
      ...missing,
      existingForeshadowId: "x",
    });
    expectRejected("invalid-candidate", {
      ...missing,
      existingForeshadowId: "x",
      links: [null],
    });
    expectRejected("mixed-scene", {
      ...missing,
      payoffs: [{ ...payoff, citations: [first, second] }],
    });
    expectRejected("no-evidence", {
      ...missing,
      payoffs: [{ ...payoff, citations: [{ ...second, quote: "" }] }],
    });
    expectRejectedIn(["scene-b"], "invalid-quote", {
      ...candidate,
      setups: [],
      payoffs: [{ ...payoff, citations: [{ ...second, quote: "" }] }],
    });
  });

  it("場面の混在は一つの仕込み・回収の中だけで判定する", () => {
    const mixed = { ...setup, citations: [first, second] };
    expectRejected(
      "mixed-scene",
      { ...candidate, setups: [mixed] },
      { ...candidate, payoffs: [mixed] },
    );
    const same = {
      ...setup,
      citations: [first, { ...first, sourceRef: "S0003" }],
    };
    expect(
      parse({ ...candidate, setups: [same, payoff] }).candidates,
    ).toStrictEqual([
      {
        ...accepted,
        setups: [{ ...same, sceneId: "scene-a" }, ...accepted.payoffs],
      },
    ]);
  });

  it("全滅は候補なしと区別する", () => {
    expect(
      parse(null, { ...candidate, setups: [], payoffs: [] }),
    ).toStrictEqual({
      ok: true,
      outcome: "all-dropped",
      candidates: [],
      dropped: [
        { index: 0, reason: "invalid-candidate" },
        { index: 1, reason: "candidate-without-setup-or-payoff" },
      ],
    });
  });

  it("回収の場面が先でも対応を変えない", () => {
    expect(
      parse({ ...candidate, setups: [payoff], payoffs: [setup] }).candidates,
    ).toStrictEqual([
      { ...accepted, setups: accepted.payoffs, payoffs: accepted.setups },
    ]);
  });

  it("取り出せない・壊れた JSON は全体の失敗とする", () => {
    for (const text of ["not JSON", "{broken}"]) {
      expect(parseForeshadowReviewResponse(text, known)).toStrictEqual({
        ok: false,
        reason: "invalid-json",
      });
    }
  });

  it("候補列や版が不正なら結果に候補を含めない", () => {
    for (const value of [
      { version },
      { version, candidates: {} },
      { candidates: [] },
      { version: "@2", candidates: [] },
    ]) {
      expect(
        parseForeshadowReviewResponse(JSON.stringify(value), known),
      ).toStrictEqual({ ok: false, reason: "invalid-shape" });
    }
  });

  it("位置・メモ・信頼度・自己申告の場面などの余分な欄を捨てる", () => {
    const extra = {
      canonicalRange: { start: 0, end: 1 },
      start: 0,
      end: 1,
      offset: 5,
      confidence: "high",
      memo: "メモ",
      sceneId: "fake",
    };
    const result = parse({
      ...candidate,
      ...extra,
      removedEntryIdCount: 9,
      setups: [{ ...setup, ...extra, citations: [{ ...first, ...extra }] }],
      payoffs: [{ ...payoff, ...extra, citations: [{ ...second, ...extra }] }],
      links: [{ ...link, ...extra }],
    });
    expect(result.candidates).toStrictEqual([accepted]);
  });

  it("対応が正しい仕込みを指しても、別の仕込みの不正で候補ごと落とす", () => {
    expectRejected("no-evidence", {
      ...candidate,
      setups: [setup, { ...setup, citations: [] }],
    });
  });

  it("引用以外の空文字は拒否せず引用の空白も変えない", () => {
    const fields = { title: "", intent: "", rationale: "", centralConcern: "" };
    const item = {
      explanation: "",
      citations: [{ ...first, quote: " ", prefix: "", suffix: "" }],
    };
    expect(
      parse({ ...candidate, ...fields, setups: [item] }).candidates,
    ).toStrictEqual([
      { ...accepted, ...fields, setups: [{ ...item, sceneId: "scene-a" }] },
    ]);
  });

  it.each([
    "causal-seed",
    "prophetic-hint",
    "object-plant",
    "character-trait",
    "atmospheric-motif",
    "dialogue-echo",
    "other",
  ])("仕込みの種類 %s を一つずつ保つ", (signalKind) => {
    expect(
      parse({ ...candidate, setups: [{ ...setup, signalKind }] }).candidates,
    ).toStrictEqual([
      { ...accepted, setups: [{ ...accepted.setups[0], signalKind }] },
    ]);
  });

  it.each([
    "causal-unlock",
    "character-reveal",
    "object-return",
    "motif-resolution",
    "thematic-payoff",
    "dialogue-echo",
    "other",
  ])("回収の種類 %s を一つずつ保つ", (signalKind) => {
    expect(
      parse({ ...candidate, payoffs: [{ ...payoff, signalKind }] }).candidates,
    ).toStrictEqual([
      { ...accepted, payoffs: [{ ...accepted.payoffs[0], signalKind }] },
    ]);
  });

  it.each([
    "direct-echo",
    "causal-unlock",
    "character-reveal",
    "object-return",
    "motif-resolution",
    "thematic-payoff",
    "other",
  ])("対応の種類 %s を一つずつ保つ", (bridgeKind) => {
    expect(
      parse({ ...candidate, links: [{ ...link, bridgeKind }] }).candidates,
    ).toStrictEqual([{ ...accepted, links: [{ ...link, bridgeKind }] }]);
  });

  it.each(["major", "moderate", "minor"])(
    "重要度 %s を仕込みと回収のそれぞれで保つ",
    (materiality) => {
      expect(
        parse({
          ...candidate,
          setups: [{ ...setup, materiality }],
          payoffs: [{ ...payoff, materiality }],
        }).candidates,
      ).toStrictEqual([
        {
          ...accepted,
          setups: [{ ...accepted.setups[0], materiality }],
          payoffs: [{ ...accepted.payoffs[0], materiality }],
        },
      ]);
    },
  );

  it.each([
    {
      higher: "invalid-candidate",
      lower: "unknown-existing-foreshadow",
      both: { ...candidate, existingForeshadowId: "missing", links: [null] },
      lowerOnly: { ...candidate, existingForeshadowId: "missing" },
    },
    {
      higher: "unknown-existing-foreshadow",
      lower: "candidate-without-setup-or-payoff",
      both: {
        ...candidate,
        existingForeshadowId: "missing",
        setups: [],
        payoffs: [],
        links: [],
      },
      lowerOnly: { ...candidate, setups: [], payoffs: [], links: [] },
    },
    {
      higher: "candidate-without-setup-or-payoff",
      lower: "invalid-link",
      both: { ...candidate, setups: [], payoffs: [] },
      lowerOnly: { ...candidate, setups: [] },
    },
    {
      higher: "placeholder-evidence",
      lower: "unknown-source",
      both: {
        ...candidate,
        setups: [{ ...setup, citations: [stub] }],
        payoffs: [{ ...payoff, citations: [unknown] }],
      },
      lowerOnly: {
        ...candidate,
        payoffs: [{ ...payoff, citations: [unknown] }],
      },
    },
    {
      higher: "unknown-source",
      lower: "mixed-scene",
      both: {
        ...candidate,
        setups: [{ ...setup, citations: [first, second] }],
        payoffs: [{ ...payoff, citations: [unknown] }],
      },
      lowerOnly: {
        ...candidate,
        setups: [{ ...setup, citations: [first, second] }],
      },
    },
    {
      higher: "mixed-scene",
      lower: "no-evidence",
      both: {
        ...candidate,
        setups: [{ ...setup, citations: [first, second] }],
        payoffs: [{ ...payoff, citations: [] }],
      },
      lowerOnly: { ...candidate, payoffs: [{ ...payoff, citations: [] }] },
    },
    {
      higher: "no-evidence",
      lower: "invalid-quote",
      both: {
        ...candidate,
        setups: [{ ...setup, citations: [] }],
        payoffs: [{ ...payoff, citations: [{ ...second, quote: "" }] }],
      },
      lowerOnly: {
        ...candidate,
        payoffs: [{ ...payoff, citations: [{ ...second, quote: "" }] }],
      },
    },
    {
      higher: "invalid-quote",
      lower: "invalid-link",
      both: {
        ...candidate,
        setups: [],
        payoffs: [{ ...payoff, citations: [{ ...second, quote: "" }] }],
      },
      lowerOnly: { ...candidate, setups: [] },
    },
  ])(
    "二つの理由に当たれば $higher を $lower より先に返す",
    ({ higher, lower, both, lowerOnly }) => {
      expect(parse(lowerOnly).dropped).toStrictEqual([
        {
          index: 0,
          reason: lower,
          ...(lower === "invalid-link" && { sceneId: "scene-b" }),
        },
      ]);
      expect(parse(both).dropped).toStrictEqual([
        {
          index: 0,
          reason: higher,
          ...(higher === "invalid-quote" && { sceneId: "scene-b" }),
        },
      ]);
    },
  );

  it("見本の空の JSON の後ろに本回答や途切れた JSON があれば、候補なしにせず失敗にする", () => {
    const sample = JSON.stringify({ version, candidates: [] });
    for (const text of [
      `見本: ${sample}\n本回答: ${JSON.stringify({ version, candidates: [candidate] })}`,
      `見本: ${sample}\n本回答: {"version"`,
    ]) {
      expect(parseForeshadowReviewResponse(text, known)).toStrictEqual({
        ok: false,
        reason: "invalid-json",
      });
    }
  });

  it("21 件を切り詰めない", () => {
    const titles = Array.from({ length: 21 }, (_, i) => String(i));
    expect(
      parse(...titles.map((title) => ({ ...candidate, title }))).candidates,
    ).toStrictEqual(titles.map((title) => ({ ...accepted, title })));
  });
});

import { describe, expect, it, vi } from "vitest";
import {
  prepareRelationPathSend,
  type RelationPathSendInput,
} from "./codexRelationPathSend.js";
import {
  findRelationPaths,
  type RelationPathRow,
} from "./codexRelationPaths.js";

const entryNames = new Map([
  ["a", "アキ"],
  ["h", "ヒナ"],
  ["s", "ソラ"],
  ["z", "ゼン"],
]);

function row(
  id: string,
  fromCodexId: string,
  toCodexId: string,
  forwardLabel: string,
  inverseLabel: string | null = null,
  directionality: RelationPathRow["directionality"] = "directed",
) {
  return {
    id,
    fromCodexId,
    toCodexId,
    forwardLabel,
    inverseLabel,
    directionality,
  };
}

const relations = [
  row("1", "a", "z", "知人"),
  row("2", "a", "h", "同僚"),
  row("3", "h", "z", "隣人"),
  row("4", "s", "a", "師匠", "弟子"),
  row("5", "s", "a", "友人", null, "symmetric"),
  row("6", "s", "z", "案内役"),
  row("7", "s", "a", "保護者"),
];

function pathsFor(rows: RelationPathRow[], startId = "a", endId = "z") {
  const search = findRelationPaths({
    relations: rows,
    allowedEntryIds: new Set(entryNames.keys()),
    startId,
    endId,
    direction: "ignore",
    maxHops: 2,
    maxPaths: 10,
    maxExpansions: 100,
  });
  if (search.kind !== "searched") throw new Error(search.kind);
  return search.paths;
}
const [directPath, hiddenPath, suppressedPath] = pathsFor(relations);

const decisions: RelationPathSendInput["currentDecisions"] = new Map([
  ["a", "allowed"],
  ["h", "hidden"],
  ["s", "suppress"],
  ["z", "allowed"],
]);
const input: RelationPathSendInput = {
  path: directPath,
  lang: "ja",
  entryNames,
  entryTypeLabels: new Map(),
  relationDisplays: new Map(
    relations.map((relation) => [relation.id, relation]),
  ),
  shown: null,
  currentDecisions: decisions,
};
const shown = { decisions, text: "ゼンはアキの知人。" };

function textFor(overrides: Partial<RelationPathSendInput>) {
  const result = prepareRelationPathSend({ ...input, ...overrides });
  if (result.kind !== "ok") throw new Error(result.kind);
  return result.text;
}

describe("prepareRelationPathSend", () => {
  const symmetric = row("1", "s", "a", "友人", "親友", "symmetric");
  it.each([
    ["対称", symmetric, "a", "s", "アキとソラは友人。", "ソラ is アキ's 友人."],
    [
      "対称の反対側",
      symmetric,
      "s",
      "a",
      "ソラとアキは友人。",
      "アキ is ソラ's 友人.",
    ],
    [
      "保存の向き",
      row("1", "a", "s", "師匠", "弟子"),
      "a",
      "s",
      "ソラはアキの師匠。",
      "ソラ is アキ's 師匠.",
    ],
    [
      "逆で裏あり",
      row("1", "s", "a", "師匠", "弟子"),
      "a",
      "s",
      "ソラはアキの弟子。",
      "ソラ is アキ's 弟子.",
    ],
    [
      "逆で裏なし",
      row("1", "s", "a", "弟子"),
      "a",
      "s",
      "アキはソラの弟子。",
      "アキ is ソラ's 弟子.",
    ],
  ] as const)(
    "%s の関係を日英の一文にする",
    (_, relation, start, end, ja, en) => {
      const selected = {
        path: pathsFor([relation], start, end)[0],
        relationDisplays: new Map([[relation.id, relation]]),
      };
      expect(textFor(selected)).toBe(ja);
      expect(textFor({ ...selected, lang: "en" })).toBe(en);
    },
  );

  it.each(["", " \t　"])(
    "逆で裏の名前が %j なら左右を入れ替える",
    (inverse) => {
      const relation = row("1", "s", "a", "師匠", inverse);
      const selected = {
        path: pathsFor([relation], "a", "s")[0],
        relationDisplays: new Map([[relation.id, relation]]),
      };
      expect(textFor(selected)).toBe("アキはソラの師匠。");
      expect(textFor({ ...selected, lang: "en" })).toBe("アキ is ソラ's 師匠.");
    },
  );

  const example = [
    row("1", "a", "s", "弟子"),
    row("2", "s", "h", "友人", null, "symmetric"),
  ];
  const twoHops = {
    path: pathsFor(example, "a", "h")[0],
    relationDisplays: new Map(example.map((r) => [r.id, r])),
    currentDecisions: new Map(decisions).set("h", "allowed"),
  };

  it("アキからソラを経てヒナへ、弟子と友人の文を段の順につなぐ", () => {
    expect(textFor(twoHops)).toBe("ソラはアキの弟子。ソラとヒナは友人。");
    expect(textFor({ ...twoHops, lang: "en" })).toBe(
      "ソラ is アキ's 弟子. ヒナ is ソラ's 友人.",
    );
  });

  it("項目名と関係名の空白・改行・制御文字をまとめ、平行する関係も順に一文ずつ続ける", () => {
    const selected = {
      path: suppressedPath,
      entryNames: new Map(entryNames).set("s", "　ソ\r\n \t\u0000ラ "),
      relationDisplays: new Map(input.relationDisplays)
        .set("4", row("4", "s", "a", "師匠", " 弟\n\u007f子　"))
        .set("6", row("6", "s", "z", "\t案内\u0085  役\r")),
    };
    expect(textFor(selected)).toBe(
      "ソ ラはアキの弟 子。アキとソ ラは友人。アキはソ ラの保護者。ゼンはソ ラの案内 役。",
    );
    expect(textFor({ ...selected, lang: "en" })).toBe(
      "ソ ラ is アキ's 弟 子. ソ ラ is アキ's 友人. アキ is ソ ラ's 保護者. ゼン is ソ ラ's 案内 役.",
    );
  });

  const sameName = new Map(entryNames).set("z", "アキ");
  const differentTypes = new Map([
    ["a", "キャラクター"],
    ["z", "場所"],
  ]);

  it("同名で種類が違う二項目には種類だけを添える", () => {
    expect(
      textFor({ entryNames: sameName, entryTypeLabels: differentTypes }),
    ).toBe("アキ（場所）はアキ（キャラクター）の知人。");
    expect(
      textFor({
        lang: "en",
        entryNames: new Map([
          ["a", "Aki"],
          ["z", "Aki"],
        ]),
        entryTypeLabels: new Map([
          ["a", "Character"],
          ["z", "Place"],
        ]),
      }),
    ).toBe("Aki (Place) is Aki (Character)'s 知人.");
  });

  it("空白をまとめると同名・同種になる二項目には道の順で番号を添える", () => {
    const selected = {
      entryNames: new Map([
        ["z", " Aki\r\n　Kai"],
        ["a", "Aki Kai"],
      ]),
      entryTypeLabels: new Map([
        ["z", "Main Character"],
        ["a", " Main\n\u0000 Character　"],
      ]),
    };
    expect(textFor(selected)).toBe(
      "Aki Kai（Main Character・2）はAki Kai（Main Character・1）の知人。",
    );
    expect(textFor({ ...selected, lang: "en" })).toBe(
      "Aki Kai (Main Character 2) is Aki Kai (Main Character 1)'s 知人.",
    );
  });

  it("番号は ID の順でなく道の順に振る（z から a への道で z が 1）", () => {
    const selected = {
      path: pathsFor([row("1", "a", "z", "知人")], "z", "a")[0],
      entryNames: new Map([
        ["a", "アキ"],
        ["z", "アキ"],
      ]),
      entryTypeLabels: new Map([
        ["a", "キャラクター"],
        ["z", "キャラクター"],
      ]),
    };
    expect(textFor(selected)).toBe(
      "アキ（キャラクター・1）はアキ（キャラクター・2）の知人。",
    );
    expect(textFor({ ...selected, lang: "en" })).toBe(
      "アキ (キャラクター 1) is アキ (キャラクター 2)'s 知人.",
    );
  });

  it("同名三項目のうちキャラクター二人だけに番号を付け、どの文でも同じ表記にする", () => {
    const selected = {
      ...twoHops,
      entryNames: new Map(entryNames).set("s", "アキ").set("h", "アキ"),
      entryTypeLabels: new Map([
        ["h", "キャラクター"],
        ["s", "場所"],
        ["a", "キャラクター"],
      ]),
    };
    expect(textFor(selected)).toBe(
      "アキ（場所）はアキ（キャラクター・1）の弟子。アキ（場所）とアキ（キャラクター・2）は友人。",
    );
    expect(textFor({ ...selected, lang: "en" })).toBe(
      "アキ (場所) is アキ (キャラクター 1)'s 弟子. アキ (キャラクター 2) is アキ (場所)'s 友人.",
    );
  });

  it("同名・同種の組が二つあると、番号は組ごとに 1 から振り直す", () => {
    const search = findRelationPaths({
      relations,
      allowedEntryIds: new Set(entryNames.keys()),
      startId: "a",
      endId: "s",
      direction: "ignore",
      maxHops: 3,
      maxPaths: 10,
      maxExpansions: 100,
    });
    if (search.kind !== "searched") throw new Error(search.kind);
    const path = search.paths.find((p) => p.entryIds.join() === "a,h,z,s");
    if (!path) throw new Error("a,h,z,s");
    const selected = {
      path,
      entryNames: new Map(entryNames).set("z", "アキ").set("h", "ソラ"),
      entryTypeLabels: new Map([
        ["a", "キャラクター"],
        ["h", "キャラクター"],
        ["s", "キャラクター"],
        ["z", "キャラクター"],
      ]),
      currentDecisions: new Map(decisions).set("h", "allowed"),
    };
    expect(textFor(selected)).toBe(
      "ソラ（キャラクター・1）はアキ（キャラクター・1）の同僚。アキ（キャラクター・2）はソラ（キャラクター・1）の隣人。アキ（キャラクター・2）はソラ（キャラクター・2）の案内役。",
    );
    expect(textFor({ ...selected, lang: "en" })).toBe(
      "ソラ (キャラクター 1) is アキ (キャラクター 1)'s 同僚. アキ (キャラクター 2) is ソラ (キャラクター 1)'s 隣人. アキ (キャラクター 2) is ソラ (キャラクター 2)'s 案内役.",
    );
  });

  it("道の外にしか同名項目がなければ種類の有無で文が変わらない", () => {
    const names = new Map(entryNames).set("h", "アキ");
    expect(textFor({ entryNames: names })).toBe(shown.text);
    expect(
      textFor({ entryNames: names, entryTypeLabels: differentTypes }),
    ).toBe(shown.text);
  });

  it("見分けの要らない項目は種類が無くても、道の上にあれば組み立てる", () => {
    const selected = {
      ...twoHops,
      entryNames: new Map(entryNames).set("h", "アキ"),
      entryTypeLabels: new Map([
        ["a", "キャラクター"],
        ["h", "場所"],
      ]),
    };
    expect(textFor(selected)).toBe(
      "ソラはアキ（キャラクター）の弟子。ソラとアキ（場所）は友人。",
    );
    expect(textFor({ ...selected, lang: "en" })).toBe(
      "ソラ is アキ (キャラクター)'s 弟子. アキ (場所) is ソラ's 友人.",
    );
  });

  it("道の外に同名・同種の項目と関係を足しても日英の文が変わらない", () => {
    const before = { entryNames: sameName, entryTypeLabels: differentTypes };
    const added = row("8", "a", "outside", "友人");
    const after = {
      entryNames: new Map(sameName).set("outside", "アキ"),
      entryTypeLabels: new Map(differentTypes).set("outside", "キャラクター"),
      relationDisplays: new Map(input.relationDisplays).set(added.id, added),
    };
    for (const lang of ["ja", "en"] as const) {
      expect
        .soft(textFor({ ...after, lang }))
        .toBe(textFor({ ...before, lang }));
    }
  });

  it.each([
    new Map([["a", "キャラクター"]]),
    new Map(differentTypes).set("z", ""),
    new Map(differentTypes).set("z", " \r\n\u0000　"),
  ])(
    "同名で種類が無いか整形後に空なら missing_entry_type を返す (%#)",
    (entryTypeLabels) => {
      expect(
        prepareRelationPathSend({
          ...input,
          entryNames: sameName,
          entryTypeLabels,
        }),
      ).toStrictEqual({ kind: "blocked", reason: "missing_entry_type" });
    },
  );

  it("見せた後に同名項目の種類だけを変えると changed を返す", () => {
    const selected = {
      ...input,
      entryNames: sameName,
      entryTypeLabels: differentTypes,
    };
    const shown = { decisions, text: textFor(selected) };
    expect(prepareRelationPathSend({ ...selected, shown }).kind).toBe("ok");
    expect(
      prepareRelationPathSend({
        ...selected,
        shown,
        entryTypeLabels: new Map(differentTypes).set("z", "組織"),
      }),
    ).toStrictEqual({ kind: "changed" });
  });

  it("hidden の道では同名でも項目名と種類を引かず、結果にも出さない", () => {
    const names = new Map(sameName);
    const types = new Map(differentTypes);
    const getName = vi.spyOn(names, "get");
    const getType = vi.spyOn(types, "get");
    expect(
      prepareRelationPathSend({
        ...input,
        path: hiddenPath,
        entryNames: names,
        entryTypeLabels: types,
      }),
    ).toStrictEqual({ kind: "blocked", reason: "hidden_entry" });
    expect(getName).not.toHaveBeenCalled();
    expect(getType).not.toHaveBeenCalled();
  });

  it("同じ盤面で hidden の道を拒み、suppress の道と通常の道を組み立てる", () => {
    expect(
      prepareRelationPathSend({ ...input, path: hiddenPath }),
    ).toStrictEqual({
      kind: "blocked",
      reason: "hidden_entry",
    });
    expect(
      prepareRelationPathSend({ ...input, path: suppressedPath }),
    ).toStrictEqual({
      kind: "ok",
      text: "ソラはアキの弟子。アキとソラは友人。アキはソラの保護者。ゼンはソラの案内役。",
      entryIds: ["a", "s", "z"],
    });
    expect(prepareRelationPathSend(input)).toStrictEqual({
      kind: "ok",
      text: "ゼンはアキの知人。",
      entryIds: ["a", "z"],
    });
  });

  it("見せた文と判定が同じなら ok を返す", () => {
    const preview = prepareRelationPathSend(input);
    if (preview.kind !== "ok") throw new Error(preview.kind);
    expect(
      prepareRelationPathSend({
        ...input,
        shown: { decisions, text: preview.text },
      }),
    ).toStrictEqual(preview);
  });

  it("見せた後に項目名を変えると changed を返す", () => {
    expect(
      prepareRelationPathSend({
        ...input,
        shown,
        entryNames: new Map(entryNames).set("z", "ゼロ"),
      }),
    ).toStrictEqual({ kind: "changed" });
  });

  it.each([
    [
      "項目名の改名",
      { entryNames: new Map(entryNames).set("z", "ゼ ン") },
      shown,
    ],
    [
      "関係名の改名",
      { relationDisplays: new Map([["1", row("1", "a", "z", "知 人")]]) },
      shown,
    ],
    [
      "見せた文の空白の数",
      { entryNames: new Map(entryNames).set("z", "ゼ ン") },
      { decisions, text: "ゼ  ンはアキの知人。" },
    ],
  ])(
    "見せた文と空白だけが違う (%s) なら changed を返す",
    (_, change, previous) => {
      expect(
        prepareRelationPathSend({ ...input, ...change, shown: previous }),
      ).toStrictEqual({ kind: "changed" });
    },
  );

  it("見せた後に関係名を変えると changed を返す", () => {
    expect(
      prepareRelationPathSend({
        ...input,
        shown,
        relationDisplays: new Map([["1", row("1", "a", "z", "友人")]]),
      }),
    ).toStrictEqual({ kind: "changed" });
  });

  it("見せた後に平行する関係を追加すると changed を返し、削除しても送らない", () => {
    const added = row("8", "a", "z", "同僚");
    const updated = {
      ...input,
      path: pathsFor([...relations, added])[0],
      relationDisplays: new Map(input.relationDisplays).set(added.id, added),
    };
    expect(prepareRelationPathSend({ ...updated, shown })).toStrictEqual({
      kind: "changed",
    });
    const preview = prepareRelationPathSend(updated);
    if (preview.kind !== "ok") throw new Error(preview.kind);
    expect(
      prepareRelationPathSend({
        ...input,
        shown: { decisions, text: preview.text },
      }).kind,
    ).not.toBe("ok");
  });

  it("見せた後に hidden になった道は changed を返す", () => {
    expect(
      prepareRelationPathSend({
        ...input,
        shown,
        currentDecisions: new Map(decisions).set("z", "hidden"),
      }),
    ).toStrictEqual({ kind: "changed" });
  });

  it("見せ直しても hidden の道は blocked を返す", () => {
    const currentDecisions = new Map(decisions).set("z", "hidden");
    expect(
      prepareRelationPathSend({
        ...input,
        shown: { ...shown, decisions: currentDecisions },
        currentDecisions,
      }),
    ).toStrictEqual({ kind: "blocked", reason: "hidden_entry" });
  });

  it("道の上の判定が suppress に変わった時も changed を返す", () => {
    expect(
      prepareRelationPathSend({
        ...input,
        shown,
        currentDecisions: new Map(decisions).set("z", "suppress"),
      }),
    ).toStrictEqual({ kind: "changed" });
  });

  it.each(["allowed", "hidden"] as const)(
    "見せた後に道の上の suppress が %s に変わると changed を返す",
    (next) => {
      const suppressedShown = {
        decisions,
        text: textFor({ path: suppressedPath }),
      };
      expect(
        prepareRelationPathSend({
          ...input,
          path: suppressedPath,
          shown: suppressedShown,
          currentDecisions: new Map(decisions).set("s", next),
        }),
      ).toStrictEqual({ kind: "changed" });
    },
  );

  it("同じ入力では同じ文を返し、道の外の判定変更は影響しない", () => {
    const selected = { ...input, path: suppressedPath };
    const result = prepareRelationPathSend(selected);
    if (result.kind !== "ok") throw new Error(result.kind);
    expect(prepareRelationPathSend(selected)).toStrictEqual(result);
    expect(
      prepareRelationPathSend({
        ...selected,
        shown: { decisions, text: result.text },
        currentDecisions: new Map(decisions).set("h", "allowed"),
      }),
    ).toStrictEqual(result);
  });

  it("道の途中の項目の名前が無いと組み立てない", () => {
    const names = new Map(entryNames);
    names.delete("s");
    expect(
      prepareRelationPathSend({
        ...input,
        path: suppressedPath,
        entryNames: names,
      }),
    ).toStrictEqual({ kind: "blocked", reason: "missing_entry_name" });
  });

  it("道の全項目の判定が済むまで項目名を引かない", () => {
    const names = new Map(entryNames);
    const getName = vi.spyOn(names, "get");
    const incomplete = new Map(decisions);
    incomplete.delete("z");
    expect(
      prepareRelationPathSend({
        ...input,
        path: suppressedPath,
        entryNames: names,
        currentDecisions: incomplete,
      }),
    ).toStrictEqual({ kind: "blocked", reason: "missing_decision" });
    expect(getName).not.toHaveBeenCalled();
  });

  it("見せた時と現在の判定の欠けは、判定の変化より優先する", () => {
    const incomplete = new Map(decisions).set("a", "hidden");
    incomplete.delete("z");
    const missing = { kind: "blocked", reason: "missing_decision" };
    expect(
      prepareRelationPathSend({
        ...input,
        shown: { ...shown, decisions: incomplete },
      }),
    ).toStrictEqual(missing);
    expect(
      prepareRelationPathSend({
        ...input,
        shown,
        currentDecisions: incomplete,
      }),
    ).toStrictEqual(missing);
  });

  it("整形後に項目名が空なら組み立てない", () => {
    expect(
      prepareRelationPathSend({
        ...input,
        entryNames: new Map(entryNames).set("a", " \u0000\n"),
      }),
    ).toStrictEqual({ kind: "blocked", reason: "missing_entry_name" });
  });

  it.each(["", "\t\u0001　"])("関係名が %j なら組み立てない", (label) => {
    expect(
      prepareRelationPathSend({
        ...input,
        relationDisplays: new Map([["1", row("1", "a", "z", label)]]),
      }),
    ).toStrictEqual({ kind: "blocked", reason: "missing_relation_display" });
  });

  it("平行する関係の表示が一つでも欠けると組み立てない", () => {
    const relationDisplays = new Map(input.relationDisplays);
    relationDisplays.delete("5");
    expect(
      prepareRelationPathSend({
        ...input,
        path: suppressedPath,
        relationDisplays,
      }),
    ).toStrictEqual({ kind: "blocked", reason: "missing_relation_display" });
  });

  const [hop] = directPath.hops;
  it.each([
    ["段の始点だけが違う", { ...directPath, hops: [{ ...hop, fromId: "s" }] }],
    ["段の終点だけが違う", { ...directPath, hops: [{ ...hop, toId: "s" }] }],
    ["段がない", { entryIds: ["a"], hops: [] }],
    ["項目数が合わない", { ...directPath, entryIds: ["a", "z", "s"] }],
    ["段の関係がない", { ...directPath, hops: [{ ...hop, relations: [] }] }],
  ] as const)("%s ときは invalid_path を返す", (_, path) => {
    expect(prepareRelationPathSend({ ...input, path })).toStrictEqual({
      kind: "blocked",
      reason: "invalid_path",
    });
  });

  it("段が判定済みの項目列と一致しない道は組み立てない", () => {
    const path = { ...hiddenPath, entryIds: suppressedPath.entryIds };
    expect(prepareRelationPathSend({ ...input, path })).toStrictEqual({
      kind: "blocked",
      reason: "invalid_path",
    });
  });
});

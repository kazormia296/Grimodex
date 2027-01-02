import { describe, expect, it, vi } from "vitest";
import { assembleCodexEntry } from "@/../electron/shared/readDomain/core/codexEntryTools";
import type { CodexEntryPhase } from "@/../electron/shared/readDomain/db/schema";
import {
  matchD4CodexMentions,
  selectD4CodexEntries,
  type D4CodexEntryRow,
  type D4CodexScene,
  type D4CodexSelectionInput,
} from "./d4CodexSelection";
import source from "./d4CodexSelection.ts?raw";

function doc(text: string, id = "private-attribute") {
  return JSON.stringify({
    type: "doc",
    content: [
      { type: "paragraph", attrs: { id }, content: [{ type: "text", text }] },
    ],
  });
}

// 概要は属性の無い doc だけを読める（属性付きの doc は読めない扱いになる）ので、概要の固定値はこちらを使う。
function summaryDoc(text: string) {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}

function plainText(value: string): string {
  return value.startsWith("{")
    ? JSON.parse(value).content[0].content[0].text
    : value;
}

function scene(bodyText: string, orderIndex = 1): D4CodexScene {
  return {
    sceneId: `s${orderIndex}`,
    nodeType: "scene",
    contextMode: null,
    title: `場面${orderIndex}`,
    orderIndex,
    bodyText,
  };
}

function entry(
  name: string,
  overrides: Partial<D4CodexEntryRow> = {},
): D4CodexEntryRow {
  return {
    id: `id-${name}`,
    name,
    summary: null,
    content: doc("本文"),
    contextMode: "mentioned",
    aliases: [],
    excludedAliases: [],
    details: [],
    ...overrides,
  };
}

function phase(
  name: string,
  sceneNumber: number,
  overrides: Partial<CodexEntryPhase> = {},
): CodexEntryPhase {
  return {
    id: `${name}-${sceneNumber}`,
    entryId: `id-${name}`,
    anchorNodeId: `s${sceneNumber}`,
    label: "変化",
    summaryOverride: null,
    contentOverride: null,
    contextModeOverride: null,
    version: 0,
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

function detail(
  label: string,
  baseValue: string | null,
  fieldType = "text",
  includeInContext = true,
) {
  return {
    definitionId: `def-${label}`,
    label,
    baseValue,
    fieldType,
    includeInContext,
  };
}

const matchText: D4CodexSelectionInput["matchText"] = async (text, targets) =>
  targets.flatMap(({ id, name, aliases }) =>
    [name, ...aliases].flatMap((word) => {
      const from = text.toLowerCase().indexOf(word.toLowerCase());
      return from < 0 ? [] : [{ entryId: id, from, to: from + word.length }];
    }),
  );

const budget = { maxEntries: 20, maxCharsPerEntry: 2000 };
const zero = {
  gateExcluded: 0,
  detailsExcluded: 0,
  overCharBudget: 0,
  overEntryBudget: 0,
};

function select(input: Partial<D4CodexSelectionInput> = {}) {
  return selectD4CodexEntries({
    scenes: [scene("灯")],
    entries: [entry("灯")],
    phases: [],
    phaseDetailOverrides: [],
    phaseResolutionMode: "reading",
    sceneTimeIndex: {
      readingOrder: new Map([
        ["s1", 0],
        ["s2", 1],
      ]),
      explicitStoryOrder: new Map(),
      inheritedStoryOrder: new Map(),
      liveSceneCount: 2,
      scheduledSceneCount: 0,
      revision: 1,
    },
    budget,
    matchText,
    plainText,
    detailPlainText: plainText,
    ...input,
  });
}

describe("D4 の Codex 選別", () => {
  it("隠した項目と未知の mode は別に照合し、件数以外を残さない", async () => {
    const matcher = vi.fn(matchText);
    const { scenes, ...rest } = await select({
      scenes: [scene("秘密の灯と符号、未公開")],
      entries: [
        entry("秘密の灯", {
          contextMode: "hidden",
          aliases: ["符号"],
          id: "secret-id",
        }),
        entry("未公開", { contextMode: "unknown" }),
        entry("灯"),
        entry("不在", { contextMode: "always" }),
      ],
      matchText: matcher,
    });
    expect(
      matcher.mock.calls.map(([, rows]) => rows.map((row) => row.name)),
    ).toEqual([
      ["灯", "不在"],
      ["秘密の灯", "未公開"],
    ]);
    expect(scenes[0].bodyText).toBe("秘密の灯と符号、未公開");
    expect(rest.codexEntries.map((row) => row.name)).toEqual(["灯"]);
    expect(rest.counts).toEqual({ ...zero, gateExcluded: 2 });
    expect(JSON.stringify(rest)).not.toMatch(/秘密の灯|符号|secret-id|未公開/);
  });

  it("基の suppress は照合せず、Phase で suppress になる項目だけを数える", async () => {
    const matcher = vi.fn(matchText);
    const result = await select({
      scenes: [scene("灯と月")],
      entries: [entry("灯"), entry("月", { contextMode: "suppress" })],
      phases: [phase("灯", 1, { contextModeOverride: "suppress" })],
      matchText: matcher,
    });
    expect(
      matcher.mock.calls.flatMap(([, rows]) => rows.map((row) => row.name)),
    ).toEqual(["灯"]);
    expect(result.codexEntries).toEqual([]);
    expect(result.counts.gateExcluded).toBe(1);
  });

  it("基で非公開なら、末尾だけでも全場面でも解除を採らない", async () => {
    const input = {
      scenes: [scene("終", 2), scene("灯")],
      entries: [entry("灯", { contextMode: "hidden" })],
    };
    const last = phase("灯", 2, {
      contextModeOverride: "always",
      summaryOverride: summaryDoc("末"),
      contentOverride: doc("後"),
    });
    expect((await select({ ...input, phases: [last] })).codexEntries).toEqual(
      [],
    );
    const first = phase("灯", 1, {
      contextModeOverride: "mentioned",
      contentOverride: doc("前"),
    });
    const result = await select({ ...input, phases: [first, last] });
    expect(result.codexEntries).toEqual([]);
    expect(result.counts).toEqual({ ...zero, gateExcluded: 1 });
  });

  it("片方で未知の上書きが効く項目を一度だけ除き、両方で見える項目は残す", async () => {
    const result = await select({
      scenes: [scene("灯と月"), scene("終", 2)],
      entries: [entry("灯"), entry("月")],
      phases: [phase("灯", 2, { contextModeOverride: "unknown" })],
    });
    expect(result.codexEntries.map((row) => row.name)).toEqual(["月"]);
    expect(result.counts.gateExcluded).toBe(1);
  });

  it.each([
    { scenes: [scene("灯と月"), scene("未登録", 3)] },
    { scenes: [scene("灯と月")], phaseResolutionMode: "invalid" },
  ])(
    "場面か解決モードが不明なら Phase 無しでも全項目を閉じる %#",
    async (input) => {
      const result = await select({
        ...input,
        entries: [entry("灯"), entry("月", { contextMode: "always" })],
      });
      expect(result.codexEntries).toEqual([]);
      expect(result.counts).toEqual({ ...zero, gateExcluded: 2 });
    },
  );

  it("ノート・フォルダは照合にも出典にも含めず、読む順で本文を連結する", async () => {
    const matcher = vi.fn(matchText);
    const result = await select({
      scenes: [
        scene("後", 2),
        { ...scene("灯"), nodeType: "note", contextMode: "hidden" },
        { ...scene("灯"), nodeType: "note" },
        { ...scene("灯"), nodeType: "folder" },
        scene("前"),
      ],
      matchText: matcher,
    });
    expect(matcher.mock.calls.map(([text]) => text)).toEqual([
      "前\n後",
      "前\n後",
    ]);
    expect(result.scenes).toMatchObject([
      { sourceRef: "S0001", bodyText: "前" },
      { sourceRef: "S0002", bodyText: "後" },
    ]);
    expect(result.codexEntries).toEqual([]);
    expect(result.estimate).toEqual({ scenes: 2, totalChars: 2 });
  });

  it("作者のメモを出力・摘要・照合対象に混ぜない", async () => {
    const row = { ...entry("灯"), notes: "作者専用" };
    const matcher = vi.fn(matchText);
    const result = await select({ entries: [row], matchText: matcher });
    expect(JSON.stringify([result, matcher.mock.calls])).not.toContain(
      row.notes,
    );
    expect(result.digest).toBe((await select()).digest);
  });

  it.each(["mentioned", "always"])(
    "%s の詳細は末尾の解決値を平文化し、消去・非対象・空白を省く",
    async (contextMode) => {
      const row = entry("灯", {
        contextMode,
        details: [
          detail("色", doc("赤")),
          detail("形", "丸", "dropdown"),
          detail("消去", "残さない"),
          detail("秘密", "非公開", "text", false),
          detail("未知", "不明", "future"),
          detail("空白", doc("  ")),
          detail("無し", null),
        ],
      });
      const result = await select({
        scenes: [scene("終", 2), scene("灯")],
        entries: [row],
        phases: [
          phase("灯", 1, { contextModeOverride: "mentioned" }),
          phase("灯", 2),
        ],
        phaseDetailOverrides: [
          { phaseId: "灯-2", definitionId: "def-色", value: doc("青") },
          { phaseId: "灯-2", definitionId: "def-消去", value: null },
        ],
      });
      expect(result.codexEntries[0].details).toEqual([
        { label: "色", value: "青" },
        { label: "形", value: "丸" },
      ]);
      expect(JSON.stringify(result)).not.toMatch(
        /private-attribute|def-色|paragraph/,
      );
    },
  );

  it("s1・s2 の末尾で解決し、範囲外の s3 だけで見える詳細は出さない", async () => {
    const result = await select({
      scenes: [scene("終", 2), scene("灯")],
      sceneTimeIndex: {
        readingOrder: new Map([
          ["s1", 0],
          ["s2", 1],
          ["s3", 2],
        ]),
        explicitStoryOrder: new Map(),
        inheritedStoryOrder: new Map(),
        liveSceneCount: 3,
        scheduledSceneCount: 0,
        revision: 1,
      },
      entries: [entry("灯", { details: [detail("色", "赤")] })],
      phases: [phase("灯", 2), phase("灯", 3)],
      phaseDetailOverrides: [
        { phaseId: "灯-2", definitionId: "def-色", value: "青" },
        { phaseId: "灯-3", definitionId: "def-色", value: "未来の色" },
      ],
    });
    expect(result.codexEntries[0].details).toEqual([
      { label: "色", value: "青" },
    ]);
  });

  it.each([null, "", doc("  ")])(
    "途中で消去された詳細は末尾で再公開されても出さず、他の欄は残す %#",
    async (value) => {
      const result = await select({
        scenes: [scene("灯"), scene("終", 2)],
        entries: [
          entry("灯", { details: [detail("色", "赤"), detail("形", "丸")] }),
        ],
        phases: [phase("灯", 1), phase("灯", 2)],
        phaseDetailOverrides: [
          { phaseId: "灯-1", definitionId: "def-色", value },
          { phaseId: "灯-2", definitionId: "def-色", value: "再公開" },
        ],
      });
      expect(result.codexEntries[0].details).toEqual([
        { label: "形", value: "丸" },
      ]);
      expect(result.counts).toEqual({ ...zero, detailsExcluded: 1 });
    },
  );

  it("基の値がなく後から足された詳細は、全場面に値がある範囲だけで採る", async () => {
    const input = {
      entries: [entry("灯", { details: [detail("色", null)] })],
      phases: [phase("灯", 2)],
      phaseDetailOverrides: [
        { phaseId: "灯-2", definitionId: "def-色", value: "青" },
      ],
    };
    const both = await select({
      ...input,
      scenes: [scene("灯"), scene("灯", 2)],
    });
    expect(both.codexEntries[0].details).toEqual([]);
    expect(both.counts).toEqual({ ...zero, detailsExcluded: 1 });
    const later = await select({ ...input, scenes: [scene("灯", 2)] });
    expect(later.codexEntries[0].details).toEqual([
      { label: "色", value: "青" },
    ]);
    expect(later.counts).toEqual(zero);
  });

  it.each([null, "", "  "])(
    "一度も値が入っていない欄は、外れても欄除外に数えない %#",
    async (value) => {
      const result = await select({
        entries: [
          entry("灯", { details: [detail("色", value), detail("形", "丸")] }),
        ],
      });
      expect(result.codexEntries[0].details).toEqual([
        { label: "形", value: "丸" },
      ]);
      expect(result.counts).toEqual(zero);
    },
  );

  it("基も Phase も値がない欄を末尾で空にしても、欄除外に数えない", async () => {
    const result = await select({
      scenes: [scene("灯"), scene("終", 2)],
      entries: [
        entry("灯", { details: [detail("色", null), detail("形", "丸")] }),
      ],
      phases: [phase("灯", 2)],
      phaseDetailOverrides: [
        { phaseId: "灯-2", definitionId: "def-色", value: "" },
      ],
    });
    expect(result.codexEntries[0].details).toEqual([
      { label: "形", value: "丸" },
    ]);
    expect(result.counts).toEqual(zero);
  });

  it("基が空でも一度入った値を末尾で消された欄は、今のとおり欄除外に数える", async () => {
    const result = await select({
      scenes: [scene("灯"), scene("終", 2)],
      entries: [entry("灯", { details: [detail("色", null)] })],
      phases: [phase("灯", 1), phase("灯", 2)],
      phaseDetailOverrides: [
        { phaseId: "灯-1", definitionId: "def-色", value: "青" },
        { phaseId: "灯-2", definitionId: "def-色", value: "" },
      ],
    });
    expect(result.codexEntries[0].details).toEqual([]);
    expect(result.counts).toEqual({ ...zero, detailsExcluded: 1 });
  });

  it("一度も値がない欄と、値があって外れた欄が同じ項目にあっても一度だけ数える", async () => {
    const result = await select({
      entries: [
        entry("灯", {
          details: [
            detail("色", null),
            detail("関係", "id-月"),
            detail("形", "丸"),
          ],
        }),
        entry("月"),
      ],
    });
    expect(result.codexEntries[0].details).toEqual([
      { label: "形", value: "丸" },
    ]);
    expect(result.counts).toEqual({ ...zero, detailsExcluded: 1 });
  });

  it("末尾の場面だけ非公開の Phase でも、項目ごと外す", async () => {
    const result = await select({
      scenes: [scene("終", 2), scene("灯")],
      entries: [entry("灯", { details: [detail("色", "赤")] })],
      phases: [phase("灯", 2, { contextModeOverride: "hidden" })],
    });
    expect(result.codexEntries).toEqual([]);
    expect(result.counts).toEqual({ ...zero, gateExcluded: 1 });
  });

  it.each(["unknown", "hidden", "suppress"])(
    "先の場面の Phase が %s なら後で公開されても項目を出さない",
    async (contextModeOverride) => {
      const result = await select({
        scenes: [scene("灯"), scene("終", 2)],
        entries: [entry("灯", { details: [detail("色", "非公開の色")] })],
        phases: [
          phase("灯", 1, { contextModeOverride }),
          phase("灯", 2, { contextModeOverride: "mentioned" }),
        ],
      });
      expect(result.codexEntries).toEqual([]);
      expect(JSON.stringify(result)).not.toContain("非公開の色");
    },
  );

  it("上書きも解除もないとき、共有の assembleCodexEntry と詳細の欄・値・順が一致する", async () => {
    const details = [
      detail("色", doc("赤")),
      detail("無し", null),
      detail("形", "丸", "dropdown"),
    ];
    const row = entry("灯", { details });
    const tool = assembleCodexEntry(
      { id: row.id, name: row.name, type: "item", aliases: null, version: 0 },
      {
        summary: null,
        content: row.content,
        mode: row.contextMode,
        released: false,
      },
      details.map((d) => ({
        id: d.definitionId,
        name: d.label,
        fieldType: d.fieldType,
        includeInContext: Number(d.includeInContext),
        version: 0,
      })),
      details.flatMap((d) =>
        d.baseValue == null
          ? []
          : [
              {
                id: d.label,
                definitionId: d.definitionId,
                value: d.baseValue,
                version: 0,
              },
            ],
      ),
      [],
      { countTokens: () => 0, extractPlainText: plainText },
    );
    const content = tool.content as {
      details: { field: string; value: string | null }[];
    };
    const expected = content.details.flatMap(({ field, value }) =>
      value == null ? [] : [{ label: field, value: plainText(value) }],
    );
    expect((await select({ entries: [row] })).codexEntries[0].details).toEqual(
      expected,
    );
  });

  it("codex_reference の参照先名も ID も出さない", async () => {
    const target = entry("参照先");
    const row = entry("灯", {
      details: [detail("関係", target.id, "codex_reference")],
    });
    const result = await select({ entries: [row, target] });
    expect(result.codexEntries[0].details).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("参照先");
    expect(result.digest).toBe((await select()).digest);
  });

  it.each([
    "id-参照先",
    doc(" id-参照先 "),
    JSON.stringify(["id-参照先", "id-削除済み"]),
    JSON.stringify(["id-削除済み"]),
    doc(JSON.stringify(["id-参照先"])),
  ])("型変更後の参照値を詳細・字数から除き、件数に残す %#", async (value) => {
    const target = entry("参照先", { contextMode: "hidden" });
    const row = entry("灯", {
      details: [detail("関係", value), detail("色", "赤")],
    });
    const result = await select({
      entries: [row, target],
      detailPlainText: (raw) => (raw.startsWith("[") ? "" : plainText(raw)),
    });
    expect(result.codexEntries[0].details).toEqual([
      { label: "色", value: "赤" },
    ]);
    expect(result.counts).toEqual({ ...zero, detailsExcluded: 1 });
    expect(result.estimate.totalChars).toBe(4);
    expect(JSON.stringify(result)).not.toMatch(/参照先|削除済み/);
  });

  it("同じ項目の複数の参照値は Phase 上書きも含め一度だけ数える", async () => {
    const result = await select({
      entries: [
        entry("灯", { details: [detail("関係", "id-月"), detail("形", "丸")] }),
        entry("月"),
      ],
      phases: [phase("灯", 1)],
      phaseDetailOverrides: [
        { phaseId: "灯-1", definitionId: "def-形", value: "id-月" },
      ],
    });
    expect(result.codexEntries[0].details).toEqual([]);
    expect(result.counts).toEqual({ ...zero, detailsExcluded: 1 });
  });

  it("全要素が既存 ID の列だけを外し、通常の配列の文章は残す", async () => {
    const result = await select({
      entries: [
        entry("灯", {
          details: [
            detail("参照", '["id-月","id-星"]'),
            detail("色", doc('["赤"]')),
            detail("空", doc("[]")),
            detail("混合", '["id-月","赤"]'),
            detail("不一致", '["id-削除済み"]'),
          ],
        }),
        entry("月", { contextMode: "hidden" }),
        entry("星"),
      ],
    });
    expect(result.codexEntries[0].details).toEqual([
      { label: "色", value: '["赤"]' },
      { label: "空", value: "[]" },
      { label: "混合", value: '["id-月","赤"]' },
      { label: "不一致", value: '["id-削除済み"]' },
    ]);
    expect(result.counts).toEqual({ ...zero, detailsExcluded: 1 });
  });

  it("項目を丸ごと外した場合は、採用項目の欄除外に重ねて数えない", async () => {
    const details = [detail("参照", "id-D")];
    const result = await select({
      scenes: [scene("ABCD")],
      entries: [
        entry("A", { details }),
        entry("B", { details, content: doc("長い文") }),
        entry("C", { details }),
        entry("D", { details, contextMode: "hidden" }),
      ],
      budget: { maxEntries: 1, maxCharsPerEntry: 2 },
    });
    expect(result.codexEntries.map((row) => row.name)).toEqual(["A"]);
    expect(result.counts).toEqual({
      gateExcluded: 1,
      detailsExcluded: 1,
      overCharBudget: 1,
      overEntryBudget: 1,
    });
  });

  it("除外別名を取り除いた後につながった別名や参照値も送らない", async () => {
    const result = await select({
      entries: [
        entry("灯", {
          excludedAliases: ["別名", "秘称"],
          content: doc("秘別名称"),
          details: [detail("関係", "id-別名月"), detail("形", "丸")],
        }),
        entry("月"),
      ],
    });
    expect(result.codexEntries[0].content).not.toContain("秘称");
    expect(result.codexEntries[0].details).toEqual([
      { label: "形", value: "丸" },
    ]);
  });

  it("作者の文章に含まれる除外項目の名前は書き換えない", async () => {
    const result = await select({
      scenes: [scene("灯と月")],
      entries: [
        entry("月", { contextMode: "hidden" }),
        entry("灯", {
          summary: "月",
          content: doc("月"),
          details: [detail("色", doc("月"))],
        }),
      ],
    });
    expect(result.scenes[0].bodyText).toBe("灯と月");
    expect(result.codexEntries).toMatchObject([
      { summary: "月", content: "月", details: [{ value: "月" }] },
    ]);
  });

  it("21 件中 20 件を採り、残り 1 件を件数超過に数える", async () => {
    const entries = Array.from({ length: 21 }, (_, i) => entry(`項目${i}番`));
    const result = await select({
      entries,
      scenes: [scene(entries.map((row) => row.name).join(" "))],
    });
    expect(result.codexEntries).toHaveLength(20);
    expect(result.counts).toEqual({ ...zero, overEntryBudget: 1 });
  });

  it("平文の要約・本文・詳細値だけを数え、件数到達後も先に字数超過で丸ごと落とす", async () => {
    const row = {
      summary: summaryDoc("短"),
      details: [detail("説明", doc("赤"))],
    };
    const result = await select({
      scenes: [scene("ABC")],
      entries: [
        entry("A", row),
        entry("B", { ...row, content: doc("長い文") }),
        entry("C"),
      ],
      budget: { maxEntries: 1, maxCharsPerEntry: 4 },
    });
    expect(result.codexEntries.map((item) => item.name)).toEqual(["A"]);
    expect(result.counts).toEqual({
      ...zero,
      overCharBudget: 1,
      overEntryBudget: 1,
    });
    expect(result.estimate).toEqual({ scenes: 1, totalChars: 7 });
  });

  it("読めない概要（属性付きの doc）は概要を null にし、原文を結果に出さない", async () => {
    const result = await select({
      entries: [entry("灯", { summary: doc("秘密の概要") })],
    });
    expect(result.codexEntries).toEqual([
      {
        id: "id-灯",
        name: "灯",
        summary: null,
        summaryUnreadable: true,
        content: "本文",
        mode: "mentioned",
        details: [],
      },
    ]);
    expect(JSON.stringify(result)).not.toMatch(
      /秘密の概要|private-attribute|paragraph/,
    );
  });

  it("場面が残らない場合は照合せず、空の選別にも摘要を付ける", async () => {
    const matcher = vi.fn(matchText);
    const result = await select({ scenes: [], matchText: matcher });
    expect(matcher).not.toHaveBeenCalled();
    expect(result).toEqual({
      scenes: [],
      codexEntries: [],
      counts: zero,
      estimate: { scenes: 0, totalChars: 0 },
      digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    });
  });

  it("二回目の照合失敗でも元の例外を返す", async () => {
    const error = new Error("照合失敗");
    const matcher = vi
      .fn(matchText)
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(error);
    await expect(select({ matchText: matcher })).rejects.toBe(error);
  });

  it("英字の大小を問わず一度でも名前なら name とし、別名だけの項目より先に残す", async () => {
    const entries = [
      entry("A", { aliases: ["別名"] }),
      entry("Zen", { aliases: ["通称"] }),
    ];
    const body = "別名 zEN 通称";
    const mentions = await matchD4CodexMentions(body, entries, matchText);
    expect(mentions.get("id-A")).toEqual(["alias"]);
    expect(mentions.get("id-Zen")).toEqual(["name"]);
    const result = await select({
      scenes: [scene(body)],
      entries,
      budget: { ...budget, maxEntries: 1 },
    });
    expect(result.codexEntries.map((row) => row.name)).toEqual(["Zen"]);
  });

  it("出力の場面・項目は指定欄だけで、要約が無くても本文を採る", async () => {
    const row = {
      ...entry("灯"),
      type: "item",
      children: ["子"],
      aliases: ["別名"],
      notes: "私用",
    };
    const result = await select({ entries: [row] });
    expect(result.scenes).toEqual([
      {
        sceneId: "s1",
        sourceRef: "S0001",
        title: "場面1",
        orderIndex: 1,
        bodyText: "灯",
      },
    ]);
    expect(result.codexEntries).toEqual([
      {
        id: "id-灯",
        name: "灯",
        summary: null,
        summaryUnreadable: false,
        content: "本文",
        mode: "mentioned",
        details: [],
      },
    ]);
  });

  it("摘要は安定し、各送信欄・除外・件数・上限・追加の覆いの変化を検知する", async () => {
    const row = entry("灯", {
      aliases: ["火"],
      summary: "光",
      details: [detail("色", doc("赤"))],
    });
    const original = { scenes: [scene("火")], entries: [row] };
    const { digest } = await select(original);
    expect((await select(original)).digest).toBe(digest);
    const edits: Partial<D4CodexSelectionInput>[] = [
      ...[
        { title: "場面2" },
        { bodyText: "火。" },
        { orderIndex: 2 },
        { sceneId: "s2" },
      ].map((change) => ({ scenes: [{ ...scene("火"), ...change }] })),
      ...[
        { id: "id-燈" },
        { name: "燈" },
        { summary: "明" },
        { content: doc("本体") },
        { details: [detail("彩", doc("赤"))] },
        { details: [detail("色", doc("青"))] },
        { contextMode: "always" },
        { contextMode: "hidden" },
      ].map((change) => ({ entries: [{ ...row, ...change }] })),
      { entries: [row, entry("火", { contextMode: "hidden" })] },
      { budget: { ...budget, maxEntries: 19 } },
      { budget: { ...budget, maxCharsPerEntry: 1999 } },
      { extraCoverage: [{ id: "foreshadow" }] },
    ];
    for (const edit of edits)
      expect((await select({ ...original, ...edit })).digest).not.toBe(digest);
    const metadata = { ...row, details: [detail("色", doc("赤", "other-id"))] };
    expect((await select({ ...original, entries: [metadata] })).digest).toBe(
      digest,
    );
  });

  it("共有の門を使い、mode の直比較や照合器・DB・store・invoke の直接 import が無い", () => {
    expect(source).not.toMatch(/contextMode\s*[!=]==?/);
    const imports = source.match(/^import\s+[\s\S]*?;/gm) ?? [];
    expect(imports.join("\n")).toContain("decideCodexAiVisibility");
    expect(imports.join("\n")).toContain("planChronicleExtractionContext");
    expect(imports.join("\n")).toContain("canIncludeResolvedCodexContext");
    for (const line of imports) {
      if (/^import type .*\/readDomain\/db\/schema";$/s.test(line)) continue;
      expect(line).not.toMatch(/codexMatcher|rustMatcher|\/db\/|store|invoke/i);
    }
  });
});

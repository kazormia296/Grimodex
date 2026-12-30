import { describe, expect, it } from "vitest";
import {
  buildAuthorshipReportV2,
  type AuthorshipReportV2Input,
} from "./authorshipReportV2";

const empty: AuthorshipReportV2Input = {
  projectId: "p",
  projectTitle: "作品",
  generatedAt: "2026-12-22T09:00:00+09:00",
  chapters: [],
  unparentedScenes: [],
  knowledge: { codexContents: [], codexSummaries: [], snippets: [] },
};

const zero = {
  human: 0,
  ai: 0,
  unknown: 0,
  unmarked: 0,
  total: 0,
  humanRatio: 0,
  aiByModel: {},
};

function marked(text: string, source: string, model?: string) {
  return {
    type: "text",
    text,
    marks: [{ type: "authorship", attrs: { source, model } }],
  };
}

function doc(...content: object[]) {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content }],
  });
}

function scene(id: string, content: string | null) {
  return { id, title: `場面${id}`, content };
}

const mixed = {
  ...empty,
  chapters: [
    {
      id: "c",
      title: "章",
      scenes: [
        scene(
          "2",
          doc(
            marked("甲乙", "human"),
            marked("?", "unknown"),
            marked("A", "ai", "a"),
          ),
        ),
        scene(
          "1",
          doc(
            marked("BC", "ai", "a"),
            marked("D", "ai", "b"),
            marked("EF", "ai"),
          ),
        ),
      ],
    },
  ],
  unparentedScenes: [
    scene("3", doc({ type: "text", text: "あいう" }, marked("G", "ai", "b"))),
  ],
};

function deepFreeze(value: unknown) {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) deepFreeze(child);
  Object.freeze(value);
}

describe("buildAuthorshipReportV2", () => {
  it("HTML の出典割合ではビート枠を除き通常本文を数える", () => {
    const { snippets } = buildAuthorshipReportV2({
      ...empty,
      knowledge: {
        ...empty.knowledge,
        snippets: [
          '<div data-type="scene-beat"><span data-authorship="ai">枠文</span></div><p><span data-authorship="human">本文</span></p>',
        ],
      },
    }).knowledge;
    expect(snippets).toEqual({ ...zero, human: 2, total: 2, humanRatio: 1 });
  });

  it("指定された日時と章・場面、別枠の資料を含む v2 の項目だけを返す", () => {
    const ai = doc(marked("文", "ai", "m"));
    const report = buildAuthorshipReportV2({
      ...empty,
      chapters: [{ id: "c", title: "章", scenes: [scene("1", ai)] }],
      unparentedScenes: [scene("2", "空")],
      knowledge: {
        codexContents: [ai],
        codexSummaries: ["要"],
        snippets: [null],
      },
    });
    const oneAi = { ...zero, ai: 1, total: 1, aiByModel: { m: 1 } };
    const plain = { ...zero, unmarked: 1, total: 1, humanRatio: 1 };
    expect(report).toEqual({
      schema: "grimodex/ai-use-authorship-report/v2",
      basis: "authorship-mark",
      unit: "utf16-code-unit",
      scope: "body-text-only",
      projectId: "p",
      projectTitle: "作品",
      generatedAt: "2026-12-22T09:00:00+09:00",
      totals: { ...oneAi, unmarked: 1, total: 2, humanRatio: 1 / 2 },
      chapters: [
        {
          id: "c",
          title: "章",
          totals: oneAi,
          scenes: [{ id: "1", title: "場面1", totals: oneAi }],
        },
      ],
      unparentedScenes: [{ id: "2", title: "場面2", totals: plain }],
      knowledge: { codexContent: oneAi, codexSummary: plain, snippets: zero },
    });
  });

  it("章と全体の humanRatio は長さの異なる場面の文字数を足してから求める", () => {
    const report = buildAuthorshipReportV2(mixed);
    expect(report.chapters[0].totals).toMatchObject({
      human: 2,
      ai: 6,
      unknown: 1,
      unmarked: 0,
      total: 9,
      humanRatio: 2 / 9,
    });
    expect(report.totals).toMatchObject({
      human: 2,
      ai: 7,
      unknown: 1,
      unmarked: 3,
      total: 13,
      humanRatio: 5 / 13,
    });
  });

  it("場面順を保ち、各段でモデル別の文字数の和が ai と一致する", () => {
    const {
      chapters: [chapter],
      unparentedScenes,
      totals,
    } = buildAuthorshipReportV2(mixed);
    expect(chapter.scenes.map((s) => s.id)).toEqual(["2", "1"]);
    const levels = [
      chapter.scenes[0].totals,
      chapter.scenes[1].totals,
      chapter.totals,
      unparentedScenes[0].totals,
      totals,
    ];
    expect(levels.map((t) => t.aiByModel)).toEqual([
      { a: 1 },
      { a: 2, b: 1, __unknown_model__: 2 },
      { a: 3, b: 1, __unknown_model__: 2 },
      { b: 1 },
      { a: 3, b: 2, __unknown_model__: 2 },
    ]);
    for (const t of levels) {
      expect(Object.values(t.aiByModel).reduce((a, b) => a + b, 0)).toBe(t.ai);
    }
  });

  it("knowledge の3枠は互いに混ぜず、場面・章・全体の数字にも足さない", () => {
    const ai = doc(marked("文", "ai", "m"));
    const report = buildAuthorshipReportV2({
      ...mixed,
      knowledge: {
        codexContents: [ai, null],
        codexSummaries: [ai, ai],
        snippets: [ai, ai, ai],
      },
    });
    const withoutKnowledge = buildAuthorshipReportV2(mixed);
    expect(report.totals).toEqual(withoutKnowledge.totals);
    expect(report.chapters).toEqual(withoutKnowledge.chapters);
    expect(report.unparentedScenes).toEqual(withoutKnowledge.unparentedScenes);
    expect(report.knowledge).toEqual({
      codexContent: { ...zero, ai: 1, total: 1, aiByModel: { m: 1 } },
      codexSummary: { ...zero, ai: 2, total: 2, aiByModel: { m: 2 } },
      snippets: { ...zero, ai: 3, total: 3, aiByModel: { m: 3 } },
    });
  });

  it("同じ HTML を断片だけで解釈し、場面・Codex 本文・概要では平文として数える", () => {
    const html = '<span data-authorship="ai" model="test/m">文</span>';
    const { unparentedScenes, knowledge } = buildAuthorshipReportV2({
      ...empty,
      unparentedScenes: [scene("1", html)],
      knowledge: {
        codexContents: [html],
        codexSummaries: [html],
        snippets: [html],
      },
    });
    for (const t of [
      unparentedScenes[0].totals,
      knowledge.codexContent,
      knowledge.codexSummary,
    ]) {
      expect(t).toEqual({
        ...zero,
        unmarked: html.length,
        total: html.length,
        humanRatio: 1,
      });
    }
    expect(knowledge.snippets).toEqual({
      ...zero,
      ai: 1,
      total: 1,
      aiByModel: { "test/m": 1 },
    });
  });

  it("断片では文書・実体参照を含む HTML・平文を合算する", () => {
    const snippets = [
      doc(marked("人", "human")),
      '<span data-authorship="ai" model="m">文&amp;</span>',
      "abc",
    ];
    const { knowledge } = buildAuthorshipReportV2({
      ...empty,
      knowledge: { ...empty.knowledge, snippets },
    });
    expect(knowledge.snippets).toEqual({
      human: 1,
      ai: 2,
      unknown: 0,
      unmarked: 3,
      total: 6,
      humanRatio: 4 / 6,
      aiByModel: { m: 2 },
    });
  });

  it("概要は平文と印付き文書を数え、null は0文字とする", () => {
    const codexSummaries = ["平文", doc(marked("文", "ai", "m")), null];
    const { knowledge } = buildAuthorshipReportV2({
      ...empty,
      knowledge: { ...empty.knowledge, codexSummaries },
    });
    expect(knowledge.codexSummary).toEqual({
      ...zero,
      ai: 1,
      unmarked: 2,
      total: 3,
      humanRatio: 2 / 3,
      aiByModel: { m: 1 },
    });
  });

  it("sceneBeat の配下の AI 文字を除外する", () => {
    const content = JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [marked("人", "human")] },
        {
          type: "sceneBeat",
          content: [
            { type: "paragraph", content: [marked("除外", "ai", "m")] },
          ],
        },
      ],
    });
    const { totals } = buildAuthorshipReportV2({
      ...empty,
      unparentedScenes: [scene("1", content)],
    });
    expect(totals).toEqual({ ...zero, human: 1, total: 1, humanRatio: 1 });
  });

  it("空なら各合計は0で、空章と本文のない場面も入力順に残す", () => {
    const report = buildAuthorshipReportV2(empty);
    expect(report.totals).toEqual(zero);
    expect(report.knowledge).toEqual({
      codexContent: zero,
      codexSummary: zero,
      snippets: zero,
    });
    expect(report.chapters).toEqual([]);
    expect(report.unparentedScenes).toEqual([]);
    const { chapters } = buildAuthorshipReportV2({
      ...empty,
      chapters: [
        { id: "b", title: "空章", scenes: [] },
        { id: "a", title: "章", scenes: [scene("1", null)] },
      ],
    });
    expect(chapters).toEqual([
      { id: "b", title: "空章", totals: zero, scenes: [] },
      {
        id: "a",
        title: "章",
        totals: zero,
        scenes: [{ id: "1", title: "場面1", totals: zero }],
      },
    ]);
  });

  it("UTF-16 で絵文字1つを2と数える", () => {
    const content = doc(marked("😀", "ai", "m"));
    const { totals } = buildAuthorshipReportV2({
      ...empty,
      unparentedScenes: [scene("1", content)],
    });
    expect(totals).toEqual({ ...zero, ai: 2, total: 2, aiByModel: { m: 2 } });
  });

  it("__proto__ もモデル名として場面・章・全体と JSON に残す", () => {
    const content = doc(marked("文字", "ai", "__proto__"));
    const report = buildAuthorshipReportV2({
      ...empty,
      chapters: [{ id: "c", title: "章", scenes: [scene("1", content)] }],
    });
    const chapter = report.chapters[0];
    for (const { aiByModel } of [
      chapter.scenes[0].totals,
      chapter.totals,
      report.totals,
    ]) {
      expect(Object.hasOwn(aiByModel, "__proto__")).toBe(true);
      expect(aiByModel["__proto__"]).toBe(2);
      expect(JSON.stringify(aiByModel)).toBe('{"__proto__":2}');
    }
  });

  it("凍結した入力から毎回同じ結果を返し、段や呼び出しの間で集計を共有しない", () => {
    const input = structuredClone({
      ...mixed,
      knowledge: {
        codexContents: ["文"],
        codexSummaries: [null],
        snippets: ["<p>片</p>"],
      },
    });
    deepFreeze(input);
    const first = buildAuthorshipReportV2(input);
    const second = buildAuthorshipReportV2(input);
    expect(second).toEqual(first);
    const chapter = first.chapters[0];
    expect(chapter.scenes[0].totals.aiByModel).not.toBe(
      chapter.totals.aiByModel,
    );
    expect(chapter.totals.aiByModel).not.toBe(first.totals.aiByModel);
    expect(first.totals.aiByModel).not.toBe(second.totals.aiByModel);
  });

  it("壊れた本文は uncounted に残し、章と全体には平文だけを足す", () => {
    const scenes = [scene("1", "{これは本文}"), scene("2", "平文")];
    const report = buildAuthorshipReportV2({
      ...empty,
      chapters: [{ id: "c", title: "章", scenes }],
    });
    const chapter = report.chapters[0];
    expect(chapter.scenes[0].totals).toEqual({
      ...zero,
      uncounted: [{ index: 0, reason: "invalid-json" }],
    });
    const plain = { ...zero, unmarked: 2, total: 2, humanRatio: 1 };
    expect(chapter.scenes[1].totals).toEqual(plain);
    expect(chapter.totals).toEqual({
      ...plain,
      uncounted: [{ sceneIndex: 0, reason: "invalid-json" }],
    });
    expect(report.totals).toEqual({
      ...plain,
      uncounted: [{ chapterIndex: 0, sceneIndex: 0, reason: "invalid-json" }],
    });
    expect(JSON.stringify(report)).not.toContain("これは本文");
  });

  it("先頭の空白に続く壊れた JSON は uncounted に残し、平文は空白ごと数える", () => {
    const { unparentedScenes, totals } = buildAuthorshipReportV2({
      ...empty,
      unparentedScenes: [
        scene("1", " {これは本文}"),
        scene("2", "\n{未完"),
        scene("3", "\u0085{未完"),
        scene("4", " 平文"),
        scene("5", "\uFEFF{未完"),
      ],
    });
    const invalid = {
      ...zero,
      uncounted: [{ index: 0, reason: "invalid-json" }],
    };
    expect(unparentedScenes.map((s) => s.totals)).toEqual([
      invalid,
      invalid,
      invalid,
      { ...zero, unmarked: 3, total: 3, humanRatio: 1 },
      { ...zero, unmarked: 4, total: 4, humanRatio: 1 },
    ]);
    expect(totals).toEqual({
      ...zero,
      unmarked: 7,
      total: 7,
      humanRatio: 1,
      uncounted: [
        { unparented: true, sceneIndex: 0, reason: "invalid-json" },
        { unparented: true, sceneIndex: 1, reason: "invalid-json" },
        { unparented: true, sceneIndex: 2, reason: "invalid-json" },
      ],
    });
  });

  it.each(["codexContent", "codexSummary", "snippets"] as const)(
    "%s は壊れた JSON の行だけを uncounted に残す",
    (field) => {
      const rows = [null, "平文", "{これは本文}", "{未完"];
      const { knowledge } = buildAuthorshipReportV2({
        ...empty,
        knowledge: {
          codexContents: rows,
          codexSummaries: rows,
          snippets: rows,
        },
      });
      expect(knowledge[field]).toEqual({
        ...zero,
        unmarked: 2,
        total: 2,
        humanRatio: 1,
        uncounted: [
          { index: 2, reason: "invalid-json" },
          { index: 3, reason: "invalid-json" },
        ],
      });
    },
  );

  it("文書でない有効な JSON は本文と断片で平文のまま数える", () => {
    const text = '{"a":1}';
    const report = buildAuthorshipReportV2({
      ...empty,
      unparentedScenes: [scene("1", text)],
      knowledge: { ...empty.knowledge, snippets: [text] },
    });
    const plain = { ...zero, unmarked: 7, total: 7, humanRatio: 1 };
    expect(report.totals).toEqual(plain);
    expect(report.knowledge.snippets).toEqual(plain);
  });

  it("列の既定値 {} は本文では0文字、概要では平文として数える", () => {
    const report = buildAuthorshipReportV2({
      ...empty,
      unparentedScenes: [scene("1", "{}")],
      knowledge: {
        codexContents: ["{}"],
        codexSummaries: ["{}"],
        snippets: ["{}"],
      },
    });
    expect(report.totals).toEqual(zero);
    expect(report.knowledge.codexContent).toEqual(zero);
    expect(report.knowledge.snippets).toEqual(zero);
    expect(report.knowledge.codexSummary).toEqual({
      ...zero,
      unmarked: 2,
      total: 2,
      humanRatio: 1,
    });
  });

  it("本文・概要・断片の文字列を報告に含めない", () => {
    const report = buildAuthorshipReportV2({
      ...empty,
      chapters: [
        {
          id: "c",
          title: "章",
          scenes: [scene("1", doc(marked("目印1", "human")))],
        },
      ],
      unparentedScenes: [scene("2", "目印2")],
      knowledge: {
        codexContents: ["目印3"],
        codexSummaries: ["目印4"],
        snippets: ["<p>目印5</p>"],
      },
    });
    expect(JSON.stringify(report)).not.toContain("目印");
  });

  it("壊れた本文だけの章でも章と全体の uncounted に位置を残す", () => {
    const { chapters, totals } = buildAuthorshipReportV2({
      ...empty,
      chapters: [
        { id: "c", title: "章", scenes: [scene("1", "{これは本文}")] },
      ],
    });
    expect.soft(chapters[0].totals).toEqual({
      ...zero,
      uncounted: [{ sceneIndex: 0, reason: "invalid-json" }],
    });
    expect.soft(totals).toEqual({
      ...zero,
      uncounted: [{ chapterIndex: 0, sceneIndex: 0, reason: "invalid-json" }],
    });
  });

  it("uncounted は章内と章外の場面の元の位置を入力順に示し、知識を含めない", () => {
    const scenes = [scene("1", null), scene("2", "{未完"), scene("3", "{未完")];
    const { chapters, totals } = buildAuthorshipReportV2({
      ...empty,
      chapters: [...mixed.chapters, { id: "d", title: "次章", scenes }],
      unparentedScenes: [scene("4", "平文"), scene("5", "{未完")],
      knowledge: { ...empty.knowledge, snippets: ["{未完"] },
    });
    expect(chapters[1].totals.uncounted).toEqual([
      { sceneIndex: 1, reason: "invalid-json" },
      { sceneIndex: 2, reason: "invalid-json" },
    ]);
    expect(totals.uncounted).toEqual([
      { chapterIndex: 1, sceneIndex: 1, reason: "invalid-json" },
      { chapterIndex: 1, sceneIndex: 2, reason: "invalid-json" },
      { unparented: true, sceneIndex: 1, reason: "invalid-json" },
    ]);
  });
});

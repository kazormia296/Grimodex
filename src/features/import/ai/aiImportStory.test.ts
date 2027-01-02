// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { GENERIC_IMPORT_RESPONSE_VERSION as version } from "@/prompts/shared/importMaterial";
import { centralSchema } from "@/features/editor/document/readStoredBody";
import { originalContent } from "./aiImportContent";
import { listScenes } from "./aiImportPartition";
import { createAiImportReview, selectedCandidates } from "./aiImportReview";
import { AiImportRun, type AiImportReply } from "./aiImportRun";
import { buildForeshadows, buildThreads, quotePosition } from "./aiImportStory";
import type {
  AiImportFile,
  AiImportRoleChoice,
  AiImportTreeItem,
} from "./aiImportTypes";

function file(key: string, path: string, lines: string[]): AiImportFile {
  return {
    key,
    path,
    format: "text",
    encoding: "utf-8",
    lines,
    charCount: lines.join("").length,
  };
}

const replied = (value: object): AiImportReply => ({
  status: "replied",
  text: JSON.stringify({
    version,
    codex: [],
    notes: [],
    snippets: [],
    scenes: [],
    threads: [],
    foreshadows: [],
    ...value,
  }),
  model: null,
});

describe("quotePosition", () => {
  const at = (content: string, quote: string): string | null => {
    const position = quotePosition(content, quote);
    return (
      position &&
      centralSchema()
        .nodeFromJSON(JSON.parse(content))
        .textBetween(position.from, position.to, "\n")
    );
  };

  it("保存する本文の中の、引用と同じ文字の位置を返す", () => {
    const text = originalContent(
      ["　朝だった。", "", "彼は左手で剣を抜いた。"],
      "text",
    );
    expect(at(text, "左手で剣を抜いた")).toBe("左手で剣を抜いた");
    const markdown = originalContent(
      ["# 題", "", "彼は **左手** で", "剣を抜いた。", "", "---", "", "夜。"],
      "markdown",
    );
    expect(at(markdown, "剣を抜いた")).toBe("剣を抜いた");
    expect(at(markdown, "は 左手 で")).toBe("は 左手 で");
  });

  it.each(["![挿絵](a.png)", "- [ ] 直す"])(
    "画像や未完了のタスク（%s）のある場面でも位置を返す",
    (line) => {
      const text = originalContent(
        ["# 題", "", line, "", "彼は左手で剣を抜いた。"],
        "markdown",
      );
      expect(quotePosition(text, "左手で剣を抜いた")).not.toBeNull();
    },
  );

  it("2 か所にある引用と、無い引用は結びつけない", () => {
    const text = originalContent(["剣を抜いた。", "剣を抜いた。"], "text");
    expect(quotePosition(text, "剣を抜いた")).toBeNull();
    expect(quotePosition(text, "槍を投げた")).toBeNull();
    expect(quotePosition("{}", "剣を抜いた")).toBeNull();
  });
});

const CASES = {
  ja: {
    prose: [
      ["第一章　旅立ち", "彼は左手で剣を抜いた。", "雨だった。"],
      ["第三章　帰還", "折れた剣が光った。", "雨だった。"],
    ],
    plan: [
      "王位継承の筋",
      "第1章で王が倒れる。",
      "第3章で王子が戻る。",
      "第九章で決着。",
      "利き手の伏線",
      "「左手で剣を抜いた」→「折れた剣が光った」",
      "天気の伏線「雨だった。」",
    ],
    name: "王位継承",
    places: ["第1章", "第3章", "第九章"],
    title: "利き手",
    quotes: ["左手で剣を抜いた", "折れた剣が光った", "雨だった。"],
  },
  en: {
    prose: [
      ["Chapter 1: Leaving", "He drew with his left hand.", "It rained."],
      ["Chapter 3: Return", "The broken sword shone.", "It rained."],
    ],
    plan: [
      "The succession",
      "In chapter 1 the king falls.",
      "In Chapter 3 the prince returns.",
      "Settled in chapter 9.",
      "The left hand",
      '"drew with his left hand" -> "broken sword shone"',
      'The weather: "It rained."',
    ],
    name: "The succession",
    places: ["chapter 1", "Chapter 3", "chapter 9"],
    title: "The left hand",
    quotes: ["drew with his left hand", "broken sword shone", "It rained."],
  },
};

describe.each(Object.entries(CASES))("筋と伏線の候補（%s）", (_, sample) => {
  const files = [
    file("F0001", "1.txt", sample.prose[0]!),
    file("F0002", "2.txt", sample.prose[1]!),
    file("F0003", "plan.txt", sample.plan),
  ];
  const thread = (name: string) => ({
    name,
    startLine: 1,
    endLine: 1,
    steps: [
      { phase: "introduce", place: sample.places[0], startLine: 2, endLine: 2 },
      { phase: "turn", place: sample.places[1], startLine: 3, endLine: 3 },
      { phase: "resolve", place: sample.places[2], startLine: 4, endLine: 4 },
      { phase: "twist", place: "", startLine: 4, endLine: 4 },
      { phase: "climax", place: "", startLine: 4, endLine: 99 },
    ],
  });
  const foreshadow = {
    title: sample.title,
    startLine: 5,
    endLine: 6,
    setupQuote: sample.quotes[0],
    payoffQuote: sample.quotes[1],
  };

  async function analyse(
    plan: object,
    roles: readonly [string, AiImportRoleChoice][] = [],
  ) {
    const run = new AiImportRun({
      files,
      roles: new Map([
        ["F0001", "manuscript"],
        ["F0002", "manuscript"],
        ["F0003", "notes"],
        ...roles,
      ]),
      send: {
        classify: vi.fn(),
        partition: vi.fn(),
        extract: async ({ path }) =>
          replied(
            path === "plan.txt"
              ? plan
              : { threads: [{ ...thread(sample.name), endLine: 2 }] },
          ),
      },
      onChange: () => undefined,
    });
    await run.start();
    return run.result((number) => `#${number}`);
  }

  it("章の名前と引用を、取り込む本文の 1 か所に決まる時だけ結びつける", async () => {
    const result = await analyse({
      threads: [thread(sample.name)],
      foreshadows: [
        foreshadow,
        {
          ...foreshadow,
          title: "weather",
          startLine: 7,
          endLine: 7,
          setupQuote: sample.quotes[2],
          payoffQuote: "not in the material",
        },
      ],
    });
    const scenes = listScenes(result.tree).map(({ id }) => id);
    // The prose files proposed threads too; those are not taken.
    expect(result.threads).toHaveLength(1);
    expect(
      result.threads[0]!.steps.map(({ phase, sceneId }) => [phase, sceneId]),
    ).toEqual([
      ["introduce", scenes[0]],
      ["turn", scenes[1]],
      ["resolve", null],
    ]);
    expect(
      result.threads[0]!.sources.map(({ startLine }) => startLine),
    ).toEqual([1, 2, 3, 4]);
    expect(result.foreshadows).toMatchObject([
      { setup: { sceneId: scenes[0] }, payoff: { sceneId: scenes[1] } },
      { setup: { text: sample.quotes[2], sceneId: null }, payoff: null },
    ]);
    // Everything was extracted, so the whole file is not offered again.
    expect(result.uncoveredChars.has("F0003")).toBe(false);
  });

  it("結びつけ先の場面を外すと、結びつけだけを外す", async () => {
    const result = await analyse({
      threads: [thread(sample.name)],
      foreshadows: [foreshadow],
    });
    const [first, second] = listScenes(result.tree);
    const review = createAiImportReview(result, files);
    const chosen = selectedCandidates({
      ...review,
      unselected: new Set([...review.unselected, first!.id]),
    });
    expect(chosen.threads[0]!.steps.map(({ sceneId }) => sceneId)).toEqual([
      null,
      second!.id,
      null,
    ]);
    expect(chosen.foreshadows[0]).toMatchObject({
      setup: { sceneId: null },
      payoff: { sceneId: second!.id },
    });
  });

  it("資料にない引用・場所・段階・行は使わない", async () => {
    const step = { phase: "turn", startLine: 3, endLine: 3 };
    const result = await analyse({
      threads: [
        { name: "gone", startLine: 90, endLine: 91, steps: [] },
        { name: "", startLine: 1, endLine: 1, steps: [] },
        {
          name: sample.name,
          startLine: 1,
          endLine: 1,
          steps: [
            { ...step, place: "1.txt" },
            { ...step, phase: "explode", place: sample.places[0] },
            "turn",
          ],
        },
        // Told again elsewhere: the same thread, not a second one.
        { ...thread(sample.name), steps: null, startLine: 4, endLine: 4 },
      ],
      foreshadows: [
        {
          ...foreshadow,
          setupQuote: sample.quotes[0]!.slice(0, 3),
          payoffQuote: { text: sample.quotes[1] },
        },
        { ...foreshadow, startLine: 7, endLine: 7, setupQuote: null },
      ],
    });
    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]!.steps).toMatchObject([
      { phase: "turn", place: "", sceneId: null },
    ]);
    expect(
      result.threads[0]!.sources.map(({ startLine }) => startLine),
    ).toEqual([1, 3, 4]);
    // The second row fills in what the first row lacked.
    expect(result.foreshadows).toHaveLength(1);
    expect(result.foreshadows[0]).toMatchObject({
      setup: null,
      payoff: { text: sample.quotes[1] },
    });
  });
});

describe("場所の名前", () => {
  const plan = file("P", "plan.txt", ["筋", "山場"]);
  const scene = (id: string, title: string, untitled = false) =>
    ({
      kind: "scene",
      id,
      title,
      untitled,
      range: { fileKey: "P", startLine: 1, endLine: 1 },
      titleFromFirstLine: false,
    }) as const;
  const linked = (tree: AiImportTreeItem[], place: string) =>
    buildThreads(
      [
        {
          fileKey: "P",
          entry: {
            name: "筋",
            startLine: 1,
            endLine: 1,
            steps: [{ phase: "turn", place, startLine: 2, endLine: 2 }],
          },
        },
      ],
      tree,
      [plan],
    )[0]!.steps[0]!.sceneId;
  const chapter = (...children: AiImportTreeItem[]): AiImportTreeItem => ({
    kind: "folder",
    id: "c",
    title: "第三章　帰還",
    children,
  });

  it("場面が 1 つの章だけを結び、いくつもある章は選ばない", () => {
    expect(linked([chapter(scene("a", "朝"))], "第3章")).toBe("a");
    expect(
      linked([chapter(scene("a", "朝"), scene("b", "夜"))], "第3章"),
    ).toBeNull();
  });

  it("アプリが付けた名前には結ばない", () => {
    expect(linked([scene("a", "場面 3", true)], "場面3")).toBeNull();
    expect(linked([scene("a", "場面 3")], "場面3")).toBe("a");
  });

  it("章の番号と、続く題の数字をつなげない", () => {
    const tree = [scene("a", "Chapter 1 2 Days Later")];
    expect(linked(tree, "Chapter 12")).toBeNull();
    expect(linked(tree, "chapter 1")).toBe("a");
  });
});

describe("説明とメモの行", () => {
  const plan = file("P", "plan.txt", ["一", "「抜いた剣」", "三", "四", "五"]);
  const entry = (startLine: number, endLine: number, setupQuote = "") => ({
    fileKey: "P",
    entry: { title: "剣", startLine, endLine, setupQuote, payoffQuote: "" },
  });
  const lines = (found: ReturnType<typeof entry>[]) =>
    buildForeshadows(found, [], [plan])[0]!.sources.map(
      ({ startLine, endLine }) => [startLine, endLine],
    );

  it("重なる範囲は 1 つにまとめ、同じ行を 2 度保存しない", () => {
    expect(lines([entry(4, 5), entry(2, 3), entry(1, 4)])).toEqual([[1, 5]]);
  });

  it("引用が項目の行の外にあれば、その行もメモに残す", () => {
    expect(lines([entry(5, 5, "抜いた剣")])).toEqual([
      [5, 5],
      [2, 2],
    ]);
  });

  it("結べない引用より、後で見つかった結べる引用を使う", () => {
    const prose = file("B", "b.txt", ["彼は光る槍を取った。"]);
    const tree: AiImportTreeItem[] = [
      {
        kind: "scene",
        id: "s",
        title: "b",
        range: { fileKey: "B", startLine: 1, endLine: 1 },
        titleFromFirstLine: false,
      },
    ];
    const [found] = buildForeshadows(
      [entry(2, 2, "抜いた剣"), entry(3, 3, "光る槍を取った")],
      tree,
      [plan, prose],
    );
    expect(found!.setup).toEqual({ text: "光る槍を取った", sceneId: "s" });
  });
});

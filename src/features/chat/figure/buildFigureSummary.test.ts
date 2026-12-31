import { describe, expect, it } from "vitest";
import type { ChatFigure } from "@/../electron/shared/chatFigure";
import { buildFigureSummary } from "./buildFigureSummary";

const figure: ChatFigure = {
  version: 1,
  kind: "relation",
  title: "第3章の時点で、誰が誰を疑っているか",
  nodes: [
    { key: "a", name: "灰原", codexId: "haibara" },
    { key: "b", name: "雪村", codexId: "yukimura" },
    { key: "c", name: "差出人不明の手紙", codexId: null },
  ],
  edges: [
    { from: "a", to: "b", label: "疑っている", direction: "forward" },
    { from: "b", to: "c", label: "隠している", direction: "forward" },
  ],
  note: "要約には含めない",
};
const none = { ids: new Set<string>(), names: [] };

describe("buildFigureSummary", () => {
  it("日本語の例を図の順で出し、空の除外名は無視する", () => {
    expect(buildFigureSummary(figure, { ...none, names: [""] }, "ja")).toBe(
      `## この会話で最後に出した図
題: 第3章の時点で、誰が誰を疑っているか
項目: 灰原 (id: haibara)、雪村 (id: yukimura)、差出人不明の手紙 (作品に無い)
線: 灰原 → 雪村「疑っている」、雪村 → 差出人不明の手紙「隠している」`,
    );
  });

  it("英語では向きのない線も区別する", () => {
    const edges = [
      figure.edges[0],
      { ...figure.edges[1], direction: "none" as const },
    ];
    expect(buildFigureSummary({ ...figure, edges }, none, "en")).toBe(
      `## Last diagram shown in this conversation
Title: 第3章の時点で、誰が誰を疑っているか
Items: 灰原 (id: haibara), 雪村 (id: yukimura), 差出人不明の手紙 (not in the work)
Links: 灰原 → 雪村 “疑っている”, 雪村 — 差出人不明の手紙 “隠している”`,
    );
  });

  it("除外 ID の項目と、その項目を始点・終点にする両方の線を落とす", () => {
    const excluded = { ...none, ids: new Set(["yukimura"]) };
    expect(buildFigureSummary(figure, excluded, "ja")).toBe(
      `## この会話で最後に出した図\n題: ${figure.title}\n項目: 灰原 (id: haibara)、差出人不明の手紙 (作品に無い)`,
    );
  });

  const uuid = "12345678-90ab-4cde-8fab-123456789011";
  const referenced = { ...figure.nodes[0], codexId: uuid };

  it.each(["1", "a"])(
    "許可した参照の UUID 内だけに除外名 %s があれば項目を残す",
    (name) => {
      const input = { ...figure, nodes: [referenced] };
      expect(buildFigureSummary(input, { ...none, names: [name] }, "ja")).toBe(
        `## この会話で最後に出した図\n題: ${figure.title}\n項目: 灰原 (id: ${uuid})`,
      );
    },
  );

  it.each(["1", `id: ${uuid}`])(
    "参照と同じ文字列 %s でも題・項目名・線に含む場合は落とす",
    (text) => {
      const input = {
        ...figure,
        title: `題${text}`,
        nodes: [
          referenced,
          figure.nodes[1],
          { ...figure.nodes[2], name: `手紙${text}` },
        ],
        edges: [{ ...figure.edges[0], label: `元${text}の仲間` }],
      };
      expect(buildFigureSummary(input, { ...none, names: ["1"] }, "ja")).toBe(
        `## この会話で最後に出した図\n項目: 灰原 (id: ${uuid})、雪村 (id: yukimura)`,
      );
    },
  );

  it.each(["id:", "id:1", "1)", "作品に無い"])(
    "UUID の境界や後続の定型文に除外名 %s が残れば全体を返さない",
    (name) => {
      const input = { ...figure, nodes: [referenced, figure.nodes[2]] };
      expect(
        buildFigureSummary(input, { ...none, names: [name] }, "ja"),
      ).toBeNull();
    },
  );

  it("別 ID・ID なしの項目名、線、題に混じった別名を幅と大小をそろえて除く", () => {
    const input: ChatFigure = {
      ...figure,
      title: "旧Ｒose家",
      nodes: [
        ...figure.nodes,
        { key: "d", name: "Roseの兄", codexId: "brother" },
        { key: "e", name: "黒いﾊﾞﾗ", codexId: null },
      ],
      edges: [
        { ...figure.edges[0], label: "rOSEの仲間" },
        { ...figure.edges[1], direction: "none" },
        { ...figure.edges[0], from: "d" },
        { ...figure.edges[1], to: "e" },
      ],
    };
    const excluded = { ...none, names: ["ｒＯＳＥ", "バラ"] };
    expect(buildFigureSummary(input, excluded, "ja")).toBe(
      `## この会話で最後に出した図
項目: 灰原 (id: haibara)、雪村 (id: yukimura)、差出人不明の手紙 (作品に無い)
線: 雪村 — 差出人不明の手紙「隠している」`,
    );
  });

  it.each([
    { names: ["改名後"], text: "旧名" },
    { names: [], text: "旧名" },
    { names: ["　白\t百 合 "], text: "白百合" },
    { names: ["白百合"], text: "白百\u0085合" },
    { names: ["白百合"], text: "白\u200b百合" },
    { names: ["白\u00ad百合"], text: "白百合" },
    { names: ["白百合"], text: "白百\u{E0100}合" },
    { names: ["バラ"], text: "ﾊ\u200bﾞﾗ" },
    { names: ["タナカ"], text: "タナカ \uff9e" },
    { names: ["タナカ"], text: "タナカ\u200b\uff9e" },
    { names: ["タナカ"], text: "タナカ \u3099" },
    { names: ["タナカ"], text: "タナカ\u200b\u3099" },
    { names: ["Zoe"], text: "Zoe \u0301" },
    { names: ["Zoe"], text: "Zoe\u200b\u0301" },
    { names: [], text: "entry-1" },
    { names: [], text: "ＥＮＴＲＹ-\u200b 1" },
  ])("題・項目名・線の除外 ($names, $text)", ({ names, text }) => {
    const input: ChatFigure = {
      ...figure,
      title: `前${text}後`,
      nodes: [
        { key: "d", name: `${text}の友人`, codexId: null },
        { ...figure.nodes[0], codexId: "entry-10" },
        figure.nodes[1],
        { key: "e", name: "旧名", codexId: "entry-1" },
      ],
      edges: [{ ...figure.edges[0], label: `元${text}の仲間` }],
    };
    const excluded = { names, ids: new Set(["entry-1"]) };
    expect(buildFigureSummary(input, excluded, "ja")).toBe(
      "## この会話で最後に出した図\n項目: 灰原 (id: entry-10)、雪村 (id: yukimura)",
    );
  });

  it("比較の鍵が空の名前を無視し、許可した表記をそのまま残す", () => {
    const input = { ...figure, title: " Ａ\u200b　Ｂ\u{E0100} " };
    const excluded = { ids: new Set(["id"]), names: ["　\u00ad"] };
    expect(buildFigureSummary(input, excluded, "ja")).toBe(
      buildFigureSummary(input, none, "ja"),
    );
    expect(buildFigureSummary(input, excluded, "ja")).toContain(input.title);
  });

  it("題の表記にかかわらず本文の除外 ID と許可した参照を区別する", () => {
    const input = { ...figure, title: "Zoe \u0301" };
    const allowed = { ...none, ids: new Set(["bara"]) };
    expect(buildFigureSummary(input, allowed, "ja")).toBe(
      buildFigureSummary(input, none, "ja"),
    );
    const excluded = { ...none, ids: new Set(["Zoe", "bara"]) };
    const summary = buildFigureSummary(input, excluded, "ja");
    expect(summary).toContain("灰原 (id: haibara)");
    expect(summary).not.toContain("題:");
  });

  it("許可した ID の後も要約の末尾まで確認する", () => {
    const nodes = [{ ...figure.nodes[0], codexId: "links-2" }, figure.nodes[1]];
    const excluded = { ...none, ids: new Set(["links"]) };
    expect(buildFigureSummary({ ...figure, nodes }, excluded, "en")).toBeNull();
  });

  it.each(["最後", "村 (ＩＤ:", "原 → 雪"])(
    "全体の確認で除外 ID %s が残るときは要約を返さない",
    (id) => {
      const excluded = { ...none, ids: new Set([id]) };
      expect(buildFigureSummary(figure, excluded, "ja")).toBeNull();
    },
  );

  it.each(["ＨＡＩＢＡＲＡ", "最後", "村 (ＩＤ:"])(
    "ID・定型文・連結部分に除外名 %s が残るときは全体を返さない",
    (name) => {
      expect(
        buildFigureSummary(figure, { ...none, names: [name] }, "ja"),
      ).toBeNull();
    },
  );

  it("固定シードで混入箇所を変えても、除外名と ID は出力のどこにも残らない", () => {
    let seed = 1729;
    const samples = [
      "ＳeCrEt",
      "ＳeC\u200brEt",
      "ﾊﾞﾗ",
      "ﾊﾞ ﾗ",
      "entry-1",
      "entry-\u00ad1",
      "旧名",
      "旧\u{E0100}名",
    ];
    function mix(value: string) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      if (seed >>> 31) return value;
      const sample = samples[(seed >>> 16) % samples.length];
      return `前${sample}${value}後`;
    }
    const excluded = { ids: new Set(["entry-1"]), names: ["secret", "バラ"] };
    for (let i = 0; i < 500; i++) {
      const input = {
        ...figure,
        title: mix(figure.title),
        nodes: [
          ...figure.nodes.map((node, j) =>
            j ? { ...node, name: mix(node.name) } : node,
          ),
          { key: "d", name: "旧名", codexId: "entry-1" },
        ],
        edges: figure.edges.map((edge) => ({
          ...edge,
          label: mix(edge.label),
        })),
      };
      const result = buildFigureSummary(input, excluded, i % 2 ? "ja" : "en");
      expect(result).toContain("灰原");
      for (const sample of samples) expect(result).not.toContain(sample);
    }
  });

  it("保存された項目の ID が不正なら要約を返さない", () => {
    const nodes = [{ ...figure.nodes[0], codexId: ["entry-1"] }];
    const input = { ...figure, nodes } as unknown as ChatFigure;
    const excluded = { ...none, ids: new Set(["entry-1"]) };
    expect(buildFigureSummary(input, excluded, "ja")).toBeNull();
  });

  it("項目が残らない場合や除外の判定に失敗した場合は null", () => {
    const excluded = { ...none, names: ["灰原", "雪村", "手紙"] };
    expect(buildFigureSummary(figure, excluded, "ja")).toBeNull();
    expect(buildFigureSummary({ ...figure, nodes: [] }, none, "ja")).toBeNull();
    const ids = new Set<string>();
    ids.has = () => {
      throw new Error("判定不能");
    };
    expect(buildFigureSummary(figure, { ...none, ids }, "ja")).toBeNull();
  });

  it.each(["ja", "en"] as const)(
    "%s: 4000 code point まで線を丸ごと残し、超えたら末尾から省く",
    (language) => {
      const nodes = Array.from({ length: 40 }, (_, i) => ({
        key: String(i),
        name: "🌙".repeat(80) + i,
        codexId: String(i),
      }));
      const edges = Array.from({ length: 4 }, (_, i) => ({
        ...figure.edges[0],
        from: "0",
        to: String(i + 1),
        label: `線${i}`,
      }));
      const one = { ...figure, nodes, edges: edges.slice(0, 1) };
      const initial = buildFigureSummary(one, none, language)!;
      expect(initial).toContain("線0");
      const padding = 4000 - [...initial].length;
      for (let i = 0; i < padding; i++) nodes[2 + (i % 38)].name += "🌙";
      const exact = buildFigureSummary(one, none, language)!;
      expect([...exact]).toHaveLength(4000);
      expect(exact).toContain("線0");

      const full = {
        ...one,
        edges: [...edges, { ...edges[0], to: "5", label: "非表示" }],
      };
      const excluded = { ...none, names: ["非表示"] };
      const suffix = language === "ja" ? "、ほか3本" : ", 3 more";
      const trimmed = buildFigureSummary(full, excluded, language)!;
      expect(
        trimmed.endsWith(language === "ja" ? "線: ほか4本" : "Links: 4 more"),
      ).toBe(true);
      nodes[39].name = Array.from(nodes[39].name)
        .slice(0, -suffix.length)
        .join("");
      const partial = buildFigureSummary(full, excluded, language)!;
      expect([...partial]).toHaveLength(4000);
      expect(partial).toContain("線0");
      expect(partial).not.toContain("線1");
      expect(partial.endsWith(suffix)).toBe(true);
      expect(
        buildFigureSummary(
          full,
          { ...none, names: ["非表示", suffix] },
          language,
        ),
      ).toBeNull();

      const tooLong = nodes.map((node) => ({
        ...node,
        name: "🌙".repeat(100),
      }));
      expect(
        buildFigureSummary({ ...full, nodes: tooLong }, none, language),
      ).toBeNull();
    },
  );
});

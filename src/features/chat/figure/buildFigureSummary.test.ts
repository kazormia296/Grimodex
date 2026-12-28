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

  it.each(["ＨＡＩＢＡＲＡ", "最後", "村 (ＩＤ:"])(
    "ID・定型文・連結部分に除外名 %s が残るときは全体を返さない",
    (name) => {
      expect(
        buildFigureSummary(figure, { ...none, names: [name] }, "ja"),
      ).toBeNull();
    },
  );

  it("固定シードで混入箇所を変えても、除外名は出力のどこにも残らない", () => {
    let seed = 1729;
    function mix(value: string) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return [value, `前ＳeCrEt${value}`, `${value}ﾊﾞﾗ後`, `前${value}後`][
        seed >>> 30
      ];
    }
    const excluded = { ...none, names: ["secret", "バラ"] };
    for (let i = 0; i < 500; i++) {
      const input = {
        ...figure,
        title: mix(figure.title),
        nodes: figure.nodes.map((node, j) =>
          j ? { ...node, name: mix(node.name) } : node,
        ),
        edges: figure.edges.map((edge) => ({
          ...edge,
          label: mix(edge.label),
        })),
      };
      const result = buildFigureSummary(input, excluded, i % 2 ? "ja" : "en");
      expect(result).toContain("灰原");
      expect(result?.normalize("NFKC")).not.toMatch(/secret|バラ/iu);
    }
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

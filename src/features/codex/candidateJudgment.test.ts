import { createHash } from "node:crypto";
import { describe, expect, it, vi, beforeEach } from "vitest";

import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";

const mockSend = vi.hoisted(() => vi.fn());
const mockBlock = vi.hoisted(() => vi.fn(() => false));
const mockUnlicensed = vi.hoisted(() => vi.fn(() => false));
const mockHidden = vi.hoisted(() => vi.fn());

vi.mock("@/features/chat/chatApi", () => ({
  sendChatMessageWithThinking: mockSend,
}));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: mockBlock,
}));
vi.mock("@/features/license/gate", () => ({
  blockIfUnlicensed: mockUnlicensed,
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/features/project/api", () => ({
  getProject: vi.fn().mockResolvedValue({ language: "ja" }),
}));
const tree = vi.hoisted(() => ({ projectId: "p1" }));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: { getState: () => tree },
}));
// hidden の判定（実物の DB を通す試験は candidateJudgment.realHidden.test.ts）。
vi.mock("./context/codexHiddenAnyPhase", () => ({
  listCodexIdsClosedForAiWithoutScene: mockHidden,
}));

// 英語の指示文の「未読込」と「読込の失敗」だけを、この試験の中で作る（実体は読込み済みのまま）。
const englishPrompts = vi.hoisted(() => ({ unloaded: false }));
vi.mock("@/prompts/index", async (original) => {
  const actual = await original<typeof import("@/prompts/index")>();
  return {
    ...actual,
    englishPromptsPending: (lang: string) =>
      englishPrompts.unloaded
        ? lang === "en"
        : actual.englishPromptsPending(lang),
    ensurePromptsForLanguage: async (
      lang: Parameters<typeof actual.ensurePromptsForLanguage>[0],
    ) => {
      if (englishPrompts.unloaded && lang === "en") {
        throw new Error("英語の指示文の読込に失敗");
      }
      return actual.ensurePromptsForLanguage(lang);
    },
  };
});

import { getProject } from "@/features/project/api";
import { judgeCandidates } from "./candidateJudgment";
import type { CodexCandidate } from "./candidateExtractor";

function cand(surface: string): CodexCandidate {
  return {
    surface,
    lemma: surface,
    count: 2,
    firstSceneId: "s1",
    context: "ctx",
    forAi: { surface, lemma: surface, count: 2, context: "ctx" },
  };
}

function aiReturns(judgments: unknown[]) {
  mockSend.mockResolvedValue({
    text: JSON.stringify({ judgments }),
    inputTokens: 1,
    outputTokens: 1,
  });
}

describe("judgeCandidates — 英語の指示文", () => {
  it("英語の作品で指示文の読込に失敗したら、隠し判定も送信もせずに止まる", async () => {
    vi.mocked(getProject).mockResolvedValueOnce({ language: "en" } as never);
    mockHidden.mockReset();
    mockSend.mockReset();
    englishPrompts.unloaded = true;
    try {
      await expect(judgeCandidates([cand("円明")], [])).rejects.toThrow();
    } finally {
      englishPrompts.unloaded = false;
    }
    expect(mockHidden).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe("judgeCandidates", () => {
  const onNoSendableCandidates = vi.fn();
  const options = { onNoSendableCandidates };

  beforeEach(() => {
    onNoSendableCandidates.mockClear();
    tree.projectId = "p1";
    mockSend.mockReset();
    mockBlock.mockReturnValue(false);
    mockHidden.mockReset();
    mockHidden.mockResolvedValue(new Set<string>());
  });

  it.each([
    {
      label: "全候補の forAi が null",
      candidates: [{ ...cand("橋"), forAi: null }],
    },
    { label: "対象外の項目と同じ名前だけ", candidates: [cand("港")] },
  ])("$label なら送信せず、引数なしで一度通知する", async ({ candidates }) => {
    mockHidden.mockResolvedValue(new Set(["e1"]));
    const result = await judgeCandidates(
      candidates,
      [{ id: "e1", name: "港", aliases: null }],
      options,
    );
    expect(result).toEqual(new Map());
    expect(mockSend).not.toHaveBeenCalled();
    expect(onNoSendableCandidates.mock.calls).toEqual([[]]);
  });

  it("ライセンス制限時は候補なしを通知しない", async () => {
    mockUnlicensed.mockReturnValueOnce(true);
    const result = await judgeCandidates(
      [{ ...cand("港"), forAi: null }],
      [],
      options,
    );
    expect(result).toEqual(new Map());
    expect(mockSend).not.toHaveBeenCalled();
    expect(onNoSendableCandidates).not.toHaveBeenCalled();
  });

  it("言及がない本文の依頼文は UTF-8 のバイト列が一致する", async () => {
    const forAi = {
      surface: "京都",
      lemma: "京都",
      count: 2,
      context: "京都は晴れ。",
    };
    const candidate = { ...forAi, firstSceneId: "s1", forAi };
    aiReturns([{ surface: "京都", suggestedType: "location" }]);
    await judgeCandidates([candidate], []);
    const prompt = mockSend.mock.calls[0][0][0].content as string;
    expect(createHash("sha256").update(prompt, "utf8").digest("hex")).toBe(
      "4c9060b46dc7ee61fe6db36b84bc8da015c875218b1494275d54d88918588e11",
    );
  });

  it("地の文での初出と回数を使い、言及だけの候補は判定しない", async () => {
    aiReturns([
      { surface: "京都", suggestedType: "location" },
      { surface: "大阪", suggestedType: "location" },
    ]);
    const result = await judgeCandidates(
      [
        { ...cand("大阪"), forAi: null },
        {
          ...cand("京都"),
          context: "京都は@大阪と@c2の間だ。",
          forAi: {
            surface: "京都",
            lemma: "キョウト",
            count: 1,
            context: "京都は　と　の間だ。",
          },
        },
      ],
      [],
      options,
    );
    expect(onNoSendableCandidates).not.toHaveBeenCalled();
    const prompt = mockSend.mock.calls[0][0][0].content as string;
    expect(prompt).toContain(
      "- surface=京都 (出現1回)\n  文脈: 京都は　と　の間だ。",
    );
    expect(prompt).not.toMatch(/大阪|c2/);
    expect([...result.keys()]).toEqual(["京都"]);
  });

  it.each([null, undefined])(
    "forAi が %s だけなら送信しない",
    async (forAi) => {
      const candidate = { ...cand("京都"), forAi: null };
      if (forAi === undefined) Reflect.deleteProperty(candidate, "forAi");
      aiReturns([{ surface: "京都", suggestedType: "location" }]);
      expect(await judgeCandidates([candidate], [])).toEqual(new Map());
      expect(mockSend).not.toHaveBeenCalled();
    },
  );

  it.each(["surface", "lemma"])(
    "評価用の %s だけが対象外の別名と一致しても送信しない",
    async (field) => {
      mockHidden.mockResolvedValue(new Set(["e1"]));
      aiReturns([{ surface: "京都", suggestedType: "location" }]);
      const candidate = cand("京都");
      const forAi = { ...candidate, [field]: "古都" };
      const result = await judgeCandidates(
        [{ ...candidate, forAi }],
        [{ id: "e1", name: "都", aliases: '["古都"]' }],
      );
      expect(result.size).toBe(0);
      expect(mockSend).not.toHaveBeenCalled();
    },
  );

  it("対象を絞った後の先頭50語だけを照合し、画面のキーで返す", async () => {
    aiReturns(
      ["東の都", "東京", "町48", "町49"].map((surface) => ({
        surface,
        suggestedType: "location",
        summary: surface,
      })),
    );
    const result = await judgeCandidates(
      [
        { ...cand("大阪"), forAi: null },
        { ...cand("東京"), forAi: cand("東の都").forAi },
        ...Array.from({ length: 50 }, (_, i) => cand(`町${i}`)),
      ],
      [],
    );
    const prompt = mockSend.mock.calls[0][0][0].content as string;
    expect(prompt).toContain("surface=東の都");
    expect(prompt).toContain("surface=町48");
    expect(prompt).not.toMatch(/東京|町49/);
    expect([...result.keys()]).toEqual(["東京", "町48"]);
    expect(result.get("東京")?.summary).toBe("東の都");
  });

  it("応答待ちに作品が切り替わっても使用量は開始時の作品に付く", async () => {
    mockSend.mockImplementationOnce(async () => {
      tree.projectId = "p2";
      return {
        text: '{"judgments":[{"surface":"円明","suggestedType":"character"}]}',
      };
    });
    await judgeCandidates([cand("円明")], []);
    expect(recordAiUsage).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "p1" }),
    );
  });

  it("種別を正規化採用し、不正種別は捨て、未知 aliasOfId は null に倒す", async () => {
    aiReturns([
      {
        surface: "円明",
        suggestedType: " Character ",
        summary: "主人公",
        aliasOfId: null,
      },
      {
        surface: "帝都",
        suggestedType: "location",
        summary: "",
        aliasOfId: "e1",
      },
      { surface: "謎", suggestedType: "bogus", summary: "", aliasOfId: null },
      { surface: "影", suggestedType: "item", summary: "", aliasOfId: "ghost" },
    ]);
    const m = await judgeCandidates(
      [cand("円明"), cand("帝都"), cand("謎"), cand("影")],
      [{ id: "e1", name: "首都", aliases: null }],
    );
    // 前後空白・大小を吸収して enum に丸める
    expect(m.get("円明")?.suggestedType).toBe("character");
    expect(m.get("円明")?.summary).toBe("主人公");
    expect(m.get("帝都")?.aliasOfId).toBe("e1"); // 既知 id は採用
    expect(m.has("謎")).toBe(false); // 不正な種別は除外
    // 種別は有効・aliasOfId だけ未知 → 判定は活かし alias は null に倒す
    expect(m.get("影")?.suggestedType).toBe("item");
    expect(m.get("影")?.aliasOfId).toBeNull();
  });

  it("入力候補に無い surface (hallucination) と空白のみ surface は捨てる", async () => {
    aiReturns([
      {
        surface: "円明",
        suggestedType: "character",
        summary: "",
        aliasOfId: null,
      },
      {
        surface: "パン屋",
        suggestedType: "location",
        summary: "",
        aliasOfId: null,
      },
      { surface: "   ", suggestedType: "item", summary: "", aliasOfId: null },
    ]);
    const m = await judgeCandidates([cand("円明")], []);
    expect(m.has("円明")).toBe(true);
    expect(m.has("パン屋")).toBe(false); // 入力に無い
    expect(m.size).toBe(1); // 空白 surface も入らない
  });

  it("policy off なら AI を呼ばず空", async () => {
    mockBlock.mockReturnValue(true);
    const m = await judgeCandidates([cand("円明")], [], options);
    expect(onNoSendableCandidates).not.toHaveBeenCalled();
    expect(m.size).toBe(0);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("候補ゼロなら AI を呼ばない", async () => {
    const m = await judgeCandidates([], [], options);
    expect(onNoSendableCandidates).not.toHaveBeenCalled();
    expect(m.size).toBe(0);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("壊れた AI 出力は失敗として通知できるよう reject する", async () => {
    mockSend.mockResolvedValue({
      text: "no json here",
      inputTokens: 0,
      outputTokens: 0,
    });
    await expect(
      judgeCandidates([cand("円明")], [], options),
    ).rejects.toMatchObject({
      code: "CODEX_JUDGMENT_NO_VALID_RESULT",
    });
    expect(onNoSendableCandidates).not.toHaveBeenCalled();
  });

  it("transport 失敗を空 Map にせず呼び出し元へ伝える", async () => {
    mockSend.mockRejectedValue(new Error("transport unavailable"));

    await expect(judgeCandidates([cand("円明")], [], options)).rejects.toThrow(
      "transport unavailable",
    );
    expect(onNoSendableCandidates).not.toHaveBeenCalled();
  });

  it("hidden の判定に失敗したら AI を呼ばず reject する（fail-closed）", async () => {
    aiReturns([]);
    mockHidden.mockRejectedValue(new Error("db unavailable"));

    await expect(
      judgeCandidates(
        [cand("円明")],
        [{ id: "e1", name: "首都", aliases: null }],
        options,
      ),
    ).rejects.toMatchObject({ code: "CODEX_JUDGMENT_HIDDEN_CHECK_FAILED" });
    expect(onNoSendableCandidates).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("hidden を除いた後で先頭 200 件の窓を数える（hidden が窓を占めても公開の項目が落ちない）", async () => {
    aiReturns([
      {
        surface: "円明",
        suggestedType: "character",
        summary: "",
        aliasOfId: null,
      },
    ]);
    // 先頭 150 件が hidden、続く 100 件が公開。除く前に 200 件で切ると公開は 50 件しか残らない。
    const all = Array.from({ length: 250 }, (_, i) => ({
      id: `id-${String(i).padStart(3, "0")}-x`,
      name: `名前${String(i).padStart(3, "0")}`,
      aliases: null,
    }));
    mockHidden.mockResolvedValue(new Set(all.slice(0, 150).map((e) => e.id)));

    await judgeCandidates([cand("円明")], all);

    const prompt = (
      mockSend.mock.calls[0][0] as Array<{ content: string }>
    )[0].content.toString();
    for (const e of all.slice(0, 150)) expect(prompt).not.toContain(e.id);
    // 公開 100 件は全部入る（窓 200 に収まる）。
    for (const e of all.slice(150)) expect(prompt).toContain(e.id);
  });

  it("hidden の id を AI が aliasOfId に返しても採用しない（knownIds は除いた後の一覧）", async () => {
    aiReturns([
      {
        surface: "円明",
        suggestedType: "character",
        summary: "",
        aliasOfId: "secret-id",
      },
    ]);
    mockHidden.mockResolvedValue(new Set(["secret-id"]));

    const m = await judgeCandidates(
      [cand("円明")],
      [
        { id: "secret-id", name: "秘匿", aliases: null },
        { id: "e1", name: "公開", aliases: null },
      ],
    );

    expect(m.get("円明")?.aliasOfId).toBeNull();
  });

  it("候補の表記が hidden の項目の名前・別名・lemma と同じなら、その候補は送らず、全部該当するなら AI を呼ばない", async () => {
    mockHidden.mockResolvedValue(new Set(["secret-id"]));
    const entries = [
      { id: "secret-id", name: "秘匿の帝都", aliases: '["影の都ヴォルグ"]' },
      { id: "e1", name: "公開", aliases: null },
    ];

    expect(await judgeCandidates([cand("影の都ヴォルグ")], entries)).toEqual(
      new Map(),
    );
    expect(mockSend).not.toHaveBeenCalled();

    aiReturns([]);
    await judgeCandidates(
      [
        cand("影の都ヴォルグ"),
        { ...cand("活用形"), lemma: "秘匿の帝都" },
        cand("円明"),
      ],
      entries,
    ).catch(() => undefined);
    const prompt = (
      mockSend.mock.calls[0][0] as Array<{ content: string }>
    )[0].content.toString();
    expect(prompt).not.toContain("影の都ヴォルグ");
    expect(prompt).not.toContain("活用形");
    expect(prompt).toContain("円明");
  });
});

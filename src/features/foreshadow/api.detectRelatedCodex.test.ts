import { describe, expect, it, beforeEach, vi } from "vitest";
import { useCodexStore } from "@/features/codex/codexStore";
import type { CodexEntry } from "@/features/codex/api";
import {
  readableSummaries,
  unreadableSummary,
  unreadableMark,
} from "@/../electron/shared/summaryTestCases";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";

vi.mock("@/features/chat/chatApi", () => ({
  sendChatMessageWithThinking: vi.fn(),
}));

vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));

// hidden の判定（resolveCodexForAi）が引く DB と Phase。where は解釈せず、store の
// entries をそのまま返す（判定は executor 側の責務）。
const h = vi.hoisted(() => ({
  phases: [] as Array<Record<string, unknown>>,
  rows: [] as Array<Record<string, unknown>>,
}));
vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: async (ids: string[]) =>
    h.phases.filter((p) => ids.includes(String(p["entryId"]))),
  listDetailOverridesByPhaseIds: async () => [],
}));
vi.mock("@/db/client", () => {
  const chain: Record<string, unknown> = {
    from: () => chain,
    where: () => chain,
    then: (
      resolve: (v: unknown[]) => unknown,
      reject: (r: unknown) => unknown,
    ) => Promise.resolve(h.rows).then(resolve, reject),
  };
  return { db: { select: () => chain } };
});

import { usePhaseStore } from "@/features/codex/phaseStore";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import { sendChatMessageWithThinking } from "@/features/chat/chatApi";
import { auditChapter, detectRelatedCodex, proposePastSetups } from "./api";

function makeEntry(overrides: Partial<CodexEntry> = {}): CodexEntry {
  return {
    id: "c-1",
    projectId: "proj-1",
    parentId: null,
    type: "character",
    name: "朱音",
    summary: "主人公。雨を嫌う。",
    content: "{}",
    icon: null,
    aliases: "[]",
    excludedAliases: "[]",
    tagsCache: null,
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    ...overrides,
  } as CodexEntry;
}

/** store と DB の fake に同じ Codex を入れる。 */
function setEntries(entries: CodexEntry[]) {
  useCodexStore.setState({ entries });
  h.rows = entries.map((e) => ({
    id: e.id,
    summary: e.summary,
    contextMode: e.contextMode,
  }));
}

describe("detectRelatedCodex", () => {
  beforeEach(() => {
    h.phases = [];
    h.rows = [];
    useCodexStore.setState({ entries: [] });
    usePhaseStore.setState({
      sceneTimeIndex: buildSceneTimeIndex([]),
      resolutionMode: "reading",
    });
  });

  it.each(readableSummaries)(
    "伏線の概要行: $name",
    async ({ stored, plain }) => {
      setEntries([makeEntry({ summary: stored })]);
      expect(JSON.stringify(await detectRelatedCodex("朱音"))).toBe(
        JSON.stringify(
          plain?.trim()
            ? [{ id: "c-1", name: "朱音", summary: plain.trim() }]
            : [],
        ),
      );
    },
  );

  it("テキストに言及されたエントリを id/name/summary で返す", async () => {
    setEntries([
      makeEntry({ id: "c-akane", name: "朱音", summary: "主人公。" }),
      makeEntry({ id: "c-rin", name: "凛", summary: "幼馴染。" }),
    ]);

    const result = await detectRelatedCodex("朱音が雨の中を歩いた。");

    expect(result).toEqual([
      { id: "c-akane", name: "朱音", summary: "主人公。" },
    ]);
  });

  it("hidden / suppress のエントリは検出対象外", async () => {
    setEntries([
      makeEntry({ id: "c-h", name: "朱音", contextMode: "hidden" }),
      makeEntry({ id: "c-s", name: "凛", contextMode: "suppress" }),
    ]);

    await expect(detectRelatedCodex("朱音と凛が話した。")).resolves.toEqual([]);
  });

  it("summary が空のエントリは除外する", async () => {
    setEntries([makeEntry({ id: "c-1", name: "朱音", summary: "  " })]);

    await expect(detectRelatedCodex("朱音が現れた。")).resolves.toEqual([]);
  });

  it("空テキストは検出せず [] を返す", async () => {
    setEntries([makeEntry()]);
    await expect(detectRelatedCodex("   ")).resolves.toEqual([]);
  });

  it("合計 3000 字を超える summary は打ち切る (inline AI と同水準の cap)", async () => {
    setEntries([
      makeEntry({ id: "c-1", name: "朱音", summary: "あ".repeat(2950) }),
      makeEntry({ id: "c-2", name: "凛", summary: "い".repeat(100) }),
    ]);

    const result = await detectRelatedCodex("朱音と凛が向かい合う。");

    expect(result.map((e) => e.id)).toEqual(["c-1"]);
  });
  it("文書の概要は平文で 3000 字の上限を数え、空段落は含めない", async () => {
    const name = "テスト項目";
    const plain = `一行目\n${"あ".repeat(2960)}`;
    const document = summaryDocFromPlain(` ${plain} `);
    expect(`- ${name}: ${document}\n`.length).toBeGreaterThan(3000);
    expect(`- ${name}: ${plain}\n`.length).toBeLessThanOrEqual(3000);
    setEntries([
      makeEntry({
        id: "c-empty",
        name: "空の項目",
        summary: summaryDocFromPlain(""),
      }),
      makeEntry({ name, summary: document }),
    ]);

    await expect(detectRelatedCodex(`空の項目と${name}`)).resolves.toEqual([
      { id: "c-1", name, summary: plain },
    ]);
  });

  describe("Phase 解決後の hidden（伏線の提案の AI）", () => {
    const now = "2026-01-01T00:00:00.000Z";
    const node = (id: string, sortOrder: string) => ({
      id,
      projectId: "proj-1",
      parentId: null,
      nodeType: "scene" as const,
      title: id,
      synopsis: null,
      intent: null,
      sortOrder,
      status: null,
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount: 0,
      createdAt: now,
      updatedAt: now,
    });
    const phase = (entryId: string, over: Record<string, unknown>) => ({
      id: `ph-${entryId}`,
      entryId,
      anchorNodeId: "scene-2",
      label: "後半",
      summaryOverride: null,
      contentOverride: null,
      contextModeOverride: null,
      version: 0,
      createdAt: now,
      updatedAt: now,
      ...over,
    });
    beforeEach(() => {
      usePhaseStore.setState({
        sceneTimeIndex: buildSceneTimeIndex([
          node("scene-1", "a0"),
          node("scene-2", "a1"),
        ]),
        resolutionMode: "reading",
      });
    });

    const hiddenPhase = phase("c-1", {
      contextModeOverride: "hidden",
      label: "秘匿 Phase の名前",
      summaryOverride: "秘匿 Phase の要約",
      contentOverride: "秘匿 Phase の本文",
    });

    it("hidden の Phase が始まっても mentioned の base だけを渡す（N1）", async () => {
      setEntries([makeEntry()]);
      h.phases = [hiddenPhase];
      for (const sceneId of ["scene-1", "scene-2"]) {
        await expect(
          detectRelatedCodex("朱音が現れた。", { sceneIds: [sceneId] }),
        ).resolves.toEqual([
          { id: "c-1", name: "朱音", summary: "主人公。雨を嫌う。" },
        ]);
      }
    });

    it("不明な mode のエントリは渡さない", async () => {
      setEntries([
        makeEntry({ id: "c-1", name: "朱音", contextMode: "weird" }),
      ]);
      await expect(detectRelatedCodex("朱音が現れた。")).resolves.toEqual([]);
    });

    it.each(["提案", "章監査"])(
      "Base と公開 Phase の概要を %s の最終プロンプトに残す",
      async (route) => {
        const plain = '{"type":"doc"}';
        const document = summaryDocFromPlain(plain);
        setEntries([
          makeEntry({ id: "b", name: "基点", summary: document }),
          makeEntry({
            id: "p",
            name: "段階",
            contextMode: "hidden",
            summary: "秘匿",
          }),
          makeEntry({
            id: "t",
            name: "項目",
            summary: summaryDocFromPlain("テストの概要"),
          }),
        ]);
        h.phases = [
          phase("p", {
            summaryOverride: document,
            contextModeOverride: "mentioned",
          }),
        ];
        const relatedCodex = await detectRelatedCodex("基点と段階と項目", {
          sceneIds: ["scene-2"],
        });
        expect
          .soft(relatedCodex)
          .toContainEqual({ id: "p", name: "段階", summary: plain });
        const send = vi.mocked(sendChatMessageWithThinking);
        send.mockResolvedValueOnce({
          text: '{"candidates":[]}',
          thinkingBlocks: [],
        });
        const operation = {
          projectId: "proj-1",
          expectedWorkspacePath: "/workspace",
          operationId: "operation",
          resourceId:
            route === "提案"
              ? "foreshadow_propose_past_setups"
              : "foreshadow_audit_chapter",
        };
        if (route === "提案") {
          const req = {
            intent: "確認",
            payoffSceneId: "scene-2",
            payoffExcerpt: "甲",
            pastScenes: [],
            relatedCodex,
          };
          await proposePastSetups(req, operation);
        } else {
          const req = {
            chapterId: "ch",
            scenes: [
              {
                sceneId: "scene-2",
                title: "場面",
                orderIndex: 1,
                bodyText: "乙",
              },
            ],
            existingForeshadows: [],
            relatedCodex,
          };
          await auditChapter(req, operation);
        }
        const prompt = send.mock.lastCall![0][0].content;
        expect(prompt).toContain(`- 基点: ${plain}`);
        expect(prompt).toContain(`- 段階: ${plain}`);
        expect(prompt).toContain("- 項目: テストの概要");
        expect(prompt).not.toContain('"content":');
        expect(prompt).not.toContain("秘匿");
      },
    );

    it.each([true, false])(
      "伏線の読めない概要を印にする 公開=%s",
      async (released) => {
        setEntries([
          makeEntry({
            contextMode: released ? "hidden" : "mentioned",
            summary: released ? "基本" : unreadableSummary,
          }),
        ]);
        if (released)
          h.phases = [
            phase("c-1", {
              summaryOverride: unreadableSummary,
              contextModeOverride: "mentioned",
            }),
          ];
        expect(
          await detectRelatedCodex("朱音", { sceneIds: ["scene-2"] }),
        ).toStrictEqual([{ id: "c-1", name: "朱音", summary: unreadableMark }]);
      },
    );

    it("base が hidden でも Phase で解除されたものは、base でなく Phase 解決後の summary を渡す", async () => {
      setEntries([
        makeEntry({
          id: "c-1",
          name: "朱音",
          summary: "base の秘匿の要約",
          contextMode: "hidden",
        }),
      ]);
      h.phases = [
        phase("c-1", {
          summaryOverride: "公開された要約",
          contextModeOverride: "mentioned",
        }),
      ];
      const result = await detectRelatedCodex("朱音が現れた。", {
        sceneIds: ["scene-2"],
      });
      expect(result).toEqual([
        { id: "c-1", name: "朱音", summary: "公開された要約" },
      ]);
      await expect(
        detectRelatedCodex("朱音が現れた。", { sceneIds: ["scene-1"] }),
      ).resolves.toEqual([]);
    });

    it("hidden でない項目の summary は Phase の summaryOverride でも置き換えない（base のまま）", async () => {
      setEntries([
        makeEntry({ id: "c-1", name: "朱音", summary: "base の要約" }),
      ]);
      h.phases = [phase("c-1", { summaryOverride: "Phase の要約" })];
      const result = await detectRelatedCodex("朱音が現れた。", {
        sceneIds: ["scene-2"],
      });
      expect(result[0]?.summary).toBe("base の要約");
    });
    it("照合は hidden を除いた候補と分ける（長い hidden の名前が、重なる hidden でない項目を消さない）", async () => {
      setEntries([
        makeEntry({
          id: "c-h",
          name: "黒い森の主",
          summary: "秘匿の要約",
          contextMode: "hidden",
        }),
        makeEntry({ id: "c-a", name: "森の主", summary: "公開の要約" }),
      ]);
      const result = await detectRelatedCodex("黒い森の主が来た。");
      expect(result.map((e) => e.id)).toEqual(["c-a"]);
      expect(JSON.stringify(result)).not.toContain("秘匿の要約");
    });

    it("Phase 解決後に suppress になる項目（base が hidden でも）は送らない", async () => {
      setEntries([
        makeEntry({ id: "c-1", name: "朱音", contextMode: "hidden" }),
      ]);
      h.phases = [phase("c-1", { contextModeOverride: "suppress" })];
      await expect(
        detectRelatedCodex("朱音が現れた。", { sceneIds: ["scene-2"] }),
      ).resolves.toEqual([]);
    });

    it("複数場面で後続の hidden Phase を飛ばし、先行の公開 Phase の要約を渡す（N1）", async () => {
      setEntries([
        makeEntry({ contextMode: "hidden", summary: "秘匿された base" }),
      ]);
      h.phases = [
        phase("c-1", {
          id: "ph-public",
          anchorNodeId: "scene-1",
          contextModeOverride: "mentioned",
          summaryOverride: "公開された要約",
        }),
        hiddenPhase,
      ];
      await expect(
        detectRelatedCodex("朱音が現れた。", {
          sceneIds: ["scene-1", "scene-2"],
        }),
      ).resolves.toEqual([
        { id: "c-1", name: "朱音", summary: "公開された要約" },
      ]);
    });
  });
});

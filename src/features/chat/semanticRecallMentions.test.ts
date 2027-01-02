import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as visibility from "@/features/codex/context/codexHiddenFromAi";
import * as search from "@/features/semantic-search/api";
import * as tree from "@/features/tree/api";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  collectSceneContext,
  createSceneContextSourceDeps,
} from "./context/sources/sceneContextSource";
import { createSceneTurnContextRequest } from "./context/turnContextRequest";
import { fetchSemanticRecall, recallParamsForLang } from "./semanticRecall";

const text = (text: string) => ({ type: "text", text });
const mention = (id: string, label?: string, kind?: string) => ({
  type: "mention",
  attrs: { id, label, kind },
});
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const doc = (...content: unknown[]) => JSON.stringify({ type: "doc", content });

function hit(chunkText: string, charStart = 0, sceneId = "past") {
  return {
    sceneId,
    indexKey: {
      sceneId,
      modelId: "m",
      embeddingDim: 2,
      chunkerVersion: "v1",
      contentHash: "a".repeat(64),
    },
    sceneTitle: sceneId,
    chunkText,
    charStart,
    charEnd: charStart + [...chunkText].length,
    score: 0.95,
    dialogueRatio: 0,
  };
}

async function recall(...hits: search.SemanticSearchHit[]) {
  vi.spyOn(search, "semanticSearch").mockResolvedValue(hits);
  const request = createSceneTurnContextRequest({
    requestId: "request",
    purpose: "send",
    projectId: "project",
    workspaceIdentity: { workspaceKey: "/workspace", workspaceOpenRevision: 1 },
    sceneId: "current",
    sessionId: null,
    mode: "chat",
    route: null,
    budget: { contextWindow: 16384, deliveryMode: "plain" },
    messages: [],
    outgoingUserMessage: "続き",
    mentionedSceneIds: [],
    mentionedCodexIds: [],
    inputPinnedEntryIds: [],
    excludedAutoEntryIds: [],
    sessionStableCodexIds: [],
    includeBodies: true,
    map: { enabled: false, boardId: null, activeBoardId: null },
    activeTab: null,
    settings: {
      injectBeats: false,
      chronicleEnabled: false,
      semanticRecallEnabled: true,
      episodicRecallEnabled: false,
      hybridRecallEnabled: false,
      semanticRerankerMode: "off",
      customChatInstruction: "",
    },
    trackRecallPromote: false,
    sourceSnapshot: {
      scene: { id: "current", title: "場面", content: "本文" },
      project: { title: "作品", language: "ja" },
    },
  });
  const deps = createSceneContextSourceDeps({
    fetchSemanticRecall,
    listCodexContextMetadata: async () =>
      ["a", "b"].map((id) => ({
        id,
        name: id === "a" ? "今の名前" : "別の名前",
        projectId: "project",
        type: "character",
        contextMode: "mentioned",
        childrenBudget: "compact",
        parentId: null,
        aliases: null,
        excludedAliases: null,
        summary: null,
        tagsCache: null,
        sourceChatMessageId: null,
        createdAt: "",
        updatedAt: "",
        version: 0,
      })),
  });
  const { promptInput } = await collectSceneContext(request, deps);
  return promptInput.semanticRecall?.map((chunk) => chunk.chunkText) ?? [];
}

describe("場面の抜粋の言及", () => {
  const bodies = new Map<string, string>();
  beforeEach(() => {
    bodies.clear();
    setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
    vi.spyOn(search, "verifySemanticRecall").mockImplementation(
      async (_, keys) => ({
        sceneIds: keys.map((key) => key.sceneId),
        messageIds: [],
        repairSceneIds: [],
      }),
    );
    vi.spyOn(tree, "loadSceneContents").mockResolvedValue(bodies);
    vi.spyOn(visibility, "visibleCodexForAi").mockResolvedValue({
      ids: ["a", "c"],
      summaries: new Map(),
      suppressed: new Set(),
    });
  });
  afterEach(() => {
    setCurrentWorkspaceIdentity(null);
    vi.restoreAllMocks();
  });

  it("言及の解決後に索引との不一致が分かった抜粋は注入しない", async () => {
    bodies.set("past", doc(paragraph(mention("a"))));
    vi.mocked(search.verifySemanticRecall).mockResolvedValueOnce({
      sceneIds: [],
      messageIds: [],
      repairSceneIds: ["past"],
    });
    const candidate = hit("@a");
    expect(await recall(candidate)).toEqual([]);
    expect(search.verifySemanticRecall).toHaveBeenCalledExactlyOnceWith(
      "project",
      [candidate.indexKey],
      [],
    );
  });

  it("保存時の表記と id だけの言及を現在の場面の名前で組み立てる", async () => {
    bodies.set(
      "past",
      doc(
        paragraph(
          mention("a", "旧名", "codex"),
          mention("a"),
          text("・"),
          mention("b"),
          mention("b", "別名"),
          mention("c", "仮名"),
          text("。"),
        ),
      ),
    );
    expect(await recall(hit("@旧名@a・@b@別名@仮名。"))).toEqual([
      "@今の名前@今の名前・。",
    ]);
    expect(visibility.visibleCodexForAi).toHaveBeenCalledExactlyOnceWith(
      ["a", "b", "c"],
      { projectId: "project", sceneId: "current" },
    );
  });

  it("段落・インライン・Codex 以外の言及を索引と同じ文字でつなぐ", async () => {
    bodies.set(
      "past",
      doc(
        paragraph(text("🌕")),
        { type: "sceneBeat", content: [paragraph(text("予定"))] },
        { type: "heading", content: [text("表題")] },
        {
          type: "generatedProseBlock",
          content: [
            paragraph(
              text("🌙\r\n空\r"),
              { type: "ruby", attrs: { base: "星", annotation: "ほし" } },
              { type: "hardBreak" },
              { type: "image" },
              { type: "span", content: [mention("a", "旧🌟")] },
            ),
          ],
        },
        paragraph(),
        paragraph(mention("a", "場面", "scene"), text("@旧🌟")),
      ),
    );
    const prefix = "🌙\n空\n星\n\uFFFC";
    const suffix = "\n\n@場面@旧🌟";
    expect(await recall(hit(prefix + "@旧🌟" + suffix, 2))).toEqual([
      prefix + "@今の名前" + suffix,
    ]);
  });

  it.each([
    ["日本語", "空".repeat(249) + "。", "月".repeat(249) + "。", "光る"],
    [
      "英語",
      "Snow ".repeat(99) + "fell.",
      " The " + "blue ".repeat(98) + "sky.",
      " I saw ",
    ],
  ])(
    "%s の長い段落で文の境界から始まる範囲を読む",
    async (_, first, second, third) => {
      const start = second + third;
      bodies.set(
        "past",
        doc(paragraph(text(first + start), mention("a", "A"), text("!"))),
      );
      expect(await recall(hit(start + "@A!", [...first].length))).toEqual([
        start + "@今の名前!",
      ]);
    },
  );

  it("長さの上限を現在の名前で組み立てた後に適用する", async () => {
    const prefix = "文".repeat(recallParamsForLang().maxChunkChars - 4);
    bodies.set("past", doc(paragraph(text(prefix), mention("a"), text("。"))));
    expect(await recall(hit(prefix + "@a。"))).toEqual([prefix + "@今の名…"]);
  });

  it("本文と範囲が一致する抜粋だけを採る", async () => {
    bodies.set("past", doc(paragraph(text("本文"))));
    bodies.set("other", "{");
    expect(
      await recall(hit("別文"), hit("文", 0, "other"), hit("本文")),
    ).toEqual(["本文"]);
    expect(
      await recall({ ...hit("本文"), charEnd: 3 }, hit("文", 0, "missing")),
    ).toEqual([]);
  });

  it("両端で分かれた言及の間の文字を読む", async () => {
    bodies.set(
      "past",
      doc(paragraph(mention("a", "風景"), text("🌱"), mention("b", "若葉"))),
    );
    expect(await recall(hit("景🌱@若", 2))).toEqual(["🌱"]);
  });

  it("渡せない言及だけの抜粋を除き、本文のある抜粋は残す", async () => {
    bodies.set("past", doc(paragraph(mention("b")), paragraph(mention("b"))));
    bodies.set("other", doc(paragraph(text("本文"))));
    expect(
      await recall(hit("@b"), hit("@b\n@b"), hit("本文", 0, "other")),
    ).toEqual(["本文"]);
  });

  it("名前の判定で例外が起きたら言及だけを空文字にして本文を残す", async () => {
    bodies.set("past", doc(paragraph(text("文"), mention("a"))));
    vi.mocked(visibility.visibleCodexForAi).mockRejectedValue(new Error());
    expect(await recall(hit("文@a"))).toEqual(["文"]);
  });
});

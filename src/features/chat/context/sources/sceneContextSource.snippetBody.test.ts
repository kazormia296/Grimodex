// @vitest-environment happy-dom
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as visibility from "@/features/codex/context/codexHiddenFromAi";
import type { Snippet } from "@/features/snippets/api";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { installSnippetBodyReader } from "@/features/trash-bin/snippetBodyText";
import { createSceneTurnContextRequest } from "../turnContextRequest";
import {
  collectSceneContext,
  createSceneContextSourceDeps,
} from "./sceneContextSource";

// 断片の本文は JSON（TipTap の doc）・平文・HTML の 3 形式で保存される。AI の文脈には
// どの形式でも本文の文字が入ること（平文・HTML が題名だけになっていた不具合の固定）。

const NOW = "2026-01-01T00:00:00.000Z";

const JSON_BODY = JSON.stringify({
  type: "doc",
  content: [
    { type: "paragraph", content: [{ type: "text", text: "第一段落" }] },
    { type: "paragraph", content: [{ type: "text", text: "第二段落" }] },
  ],
});
const PLAIN_BODY = "一行目\n二行目\n三行目";
const HTML_BODY = "<p>一行目</p><p>二行目</p>";

const FORMS = [
  { name: "JSON", raw: JSON_BODY, text: "第一段落 第二段落" },
  { name: "平文", raw: PLAIN_BODY, text: "一行目\n二行目\n三行目" },
  { name: "HTML", raw: HTML_BODY, text: "一行目\n二行目" },
] as const;

// 空の本文。空の時だけ、題名の fallback になる。
const EMPTY_BODIES: Array<string | null | undefined> = [
  null,
  undefined,
  "",
  "{}",
  "   ",
];
// 空ではないが doc でも HTML でもない本文。例外を投げず、文字のまま読む。
const ODD_BODIES = ["null", "123", '"abc"', '{"a":1}'] as const;

const sceneNode: TreeNodeData = {
  id: "scene-1",
  projectId: "project-1",
  parentId: null,
  nodeType: "scene",
  title: "Scene",
  synopsis: null,
  intent: null,
  sortOrder: "a0",
  status: null,
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  charCount: 0,
  createdAt: NOW,
  updatedAt: NOW,
};

function snippet(content: string | null | undefined): Snippet {
  return {
    id: "snippet-1",
    projectId: "project-1",
    sceneId: null,
    title: "題名",
    content,
    version: 0,
    tagsCache: null,
    sourceChatMessageId: null,
    usageCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as Snippet;
}

const entries = [
  { id: "v", name: "今の名", contextMode: "mentioned" },
  { id: "h", name: "秘名", contextMode: "hidden" },
].map((e) => ({ ...e, type: "character", projectId: "project-1" }));

function request(overrides: {
  sessionId?: string;
  activeSnippet?: boolean;
  mentions?: boolean;
}) {
  return createSceneTurnContextRequest({
    requestId: "request-1",
    purpose: "live",
    projectId: "project-1",
    sessionId: overrides.sessionId ?? null,
    sceneId: "scene-1",
    mode: "chat",
    route: null,
    budget: { contextWindow: 16_384, deliveryMode: "plain" },
    messages: [],
    outgoingUserMessage: "",
    mentionedSceneIds: [],
    mentionedCodexIds: [],
    inputPinnedEntryIds: [],
    excludedAutoEntryIds: [],
    sessionStableCodexIds: [],
    includeBodies: true,
    map: { enabled: false, boardId: null, activeBoardId: null },
    activeTab: overrides.activeSnippet
      ? { nodeId: "snippet-1", contentType: "snippet" }
      : null,
    settings: {
      injectBeats: false,
      chronicleEnabled: false,
      semanticRecallEnabled: false,
      episodicRecallEnabled: false,
      hybridRecallEnabled: false,
      semanticRerankerMode: "off",
      customChatInstruction: "",
    },
    trackRecallPromote: false,
    sourceSnapshot: {
      scene: { id: "scene-1", title: "Scene", content: "Body" },
      project: { title: "Project", language: "en" },
      prefetchedCodexEntries: overrides.mentions ? (entries as never) : [],
    },
  });
}

async function pinned(content: string | null | undefined, mentions = false) {
  const result = await collectSceneContext(
    request({ sessionId: "session-1", mentions }),
    createSceneContextSourceDeps({
      listTreeNodes: () => [sceneNode],
      listPinnedSnippets: async () => [
        {
          id: "snippet-1",
          title: "題名",
          content: content as string,
          pinnedType: "snippet",
        },
      ],
    }),
  );
  return result.promptInput.pinnedSnippets?.[0]?.content;
}

async function activeTab(content: string | null | undefined) {
  const result = await collectSceneContext(
    request({ activeSnippet: true }),
    createSceneContextSourceDeps({
      listTreeNodes: () => [sceneNode],
      getSnippet: async () => snippet(content),
    }),
  );
  return result.promptInput.activeTabContent?.content;
}

const PATHS = [
  { name: "pinned（L4）", read: pinned },
  { name: "active tab（L3）", read: activeTab },
] as const;

describe("sceneContextSource の断片の本文", () => {
  beforeAll(() => {
    // 試験環境は未登録で、未登録の fallback は非 JSON の本文を生のまま返す。
    installSnippetBodyReader();
  });

  const content =
    "<p>@手書き" +
    ["v", "h", "missing"]
      .map(
        (id) =>
          `<span data-label="旧名" data-type="mention" data-id="${id}">@旧名</span>`,
      )
      .join("") +
    "</p>";

  it("pin・tab・setup・payoff・open の言及を場面で一度だけ判定する", async () => {
    const check = vi.spyOn(visibility, "visibleCodexForAi").mockResolvedValue({
      ids: ["v", "missing"],
      summaries: new Map(),
      suppressed: new Set(["v"]),
    });
    const item = {
      title: "題",
      intent: `${content}<span data-codex-semantic-link="" data-codex-entry-label="秘名">文</span>`,
    };
    const { promptInput } = await collectSceneContext(
      request({ sessionId: "s", activeSnippet: true, mentions: true }),
      createSceneContextSourceDeps({
        listTreeNodes: () => [sceneNode],
        listPinnedSnippets: async () => [
          { id: "p", title: "題", content, pinnedType: "snippet" },
        ],
        getSnippet: async () => snippet(content),
        getSceneForeshadow: async () =>
          ({ setups: [item], payoffs: [item] }) as never,
        listOpenForeshadows: async () => [item] as never,
      }),
    );
    expect
      .soft(promptInput.pinnedSnippets?.[0]?.content)
      .toBe("@手書き@今の名");
    expect.soft(promptInput.activeTabContent?.content).toBe("@手書き@今の名");
    for (const row of [
      promptInput.sceneForeshadow?.setups[0],
      promptInput.sceneForeshadow?.payoffs[0],
      promptInput.openForeshadows?.[0],
    ]) {
      expect.soft(row?.intent).toBe("<p>@手書き@今の名</p>文");
    }
    expect(item.intent).toContain("旧名");
    expect(check).toHaveBeenCalledExactlyOnceWith(["v", "h", "missing"], {
      projectId: "project-1",
      sceneId: "scene-1",
    });
    check.mockRestore();
  });

  it("判定の例外時は名前なし", async () => {
    const check = vi
      .spyOn(visibility, "visibleCodexForAi")
      .mockRejectedValue(new Error("DB"));
    expect(await pinned(content, true)).toBe("@手書き");
    check.mockRestore();
  });

  for (const path of PATHS) {
    describe(path.name, () => {
      it.each(FORMS)(
        "$name の本文の文字が入る（タグは入らない）",
        async (form) => {
          const text = await path.read(form.raw);
          expect(text).toBe(form.text);
          expect(text).not.toContain("<p>");
        },
      );

      it.each(EMPTY_BODIES)(
        "空の本文 %j は例外を投げず、空の時だけ題名",
        async (raw) => {
          await expect(path.read(raw)).resolves.toBe("題名");
        },
      );

      it.each(ODD_BODIES)(
        "変な本文 %j でも例外を投げず、文字のまま読む",
        async (raw) => {
          await expect(path.read(raw)).resolves.toBe(raw);
        },
      );
    });
  }
});

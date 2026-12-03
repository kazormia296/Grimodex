// @vitest-environment happy-dom
import { beforeAll, describe, expect, it } from "vitest";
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

function request(overrides: { sessionId?: string; activeSnippet?: boolean }) {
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
      prefetchedCodexEntries: [],
    },
  });
}

async function pinned(content: string | null | undefined) {
  const result = await collectSceneContext(
    request({ sessionId: "session-1" }),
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

// @vitest-environment happy-dom
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as visibility from "@/features/codex/context/codexHiddenFromAi";
import type { Snippet } from "@/features/snippets/api";
import { installSnippetBodyReader } from "@/features/trash-bin/snippetBodyText";
import {
  createNonSceneTurnContextRequest,
  type CreateNonSceneTurnContextRequestInput,
} from "../turnContextRequest";
import {
  collectNonSceneContext,
  createNonSceneContextSourceDeps,
} from "./nonSceneContextSource";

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

function request(
  overrides: Partial<CreateNonSceneTurnContextRequestInput> = {},
) {
  return createNonSceneTurnContextRequest({
    requestId: "context-request",
    purpose: "live",
    projectId: "project-1",
    sessionId: null,
    scope: { kind: "project" },
    containerScope: "project",
    scopeAnchorId: null,
    activeSceneId: "scene-1",
    activeProjectId: "project-1",
    agentToolsAvailable: false,
    mode: "chat",
    route: null,
    budget: { contextWindow: 8_192, deliveryMode: "plain" },
    messages: [],
    outgoingUserMessage: "",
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
      semanticRecallEnabled: false,
      episodicRecallEnabled: false,
      hybridRecallEnabled: false,
      semanticRerankerMode: "off",
      customChatInstruction: "",
    },
    trackRecallPromote: false,
    sourceSnapshot: { treeNodes: [], plotThreadIds: [], plotThreadLinks: [] },
    ...overrides,
  });
}

const project = async () => ({ title: "Project", language: "en" });

async function pinned(content: string | null | undefined) {
  const result = await collectNonSceneContext(
    request({ sessionId: "session-1" }),
    createNonSceneContextSourceDeps({
      fetchProjectContext: project,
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
  const result = await collectNonSceneContext(
    request({ activeTab: { nodeId: "snippet-1", contentType: "snippet" } }),
    createNonSceneContextSourceDeps({
      fetchProjectContext: project,
      getSnippet: async () => snippet(content),
    }),
  );
  return result.promptInput.activeTabContent?.content;
}

async function focusBody(content: string | null | undefined) {
  const result = await collectNonSceneContext(
    request({
      scope: { kind: "snippet", snippetId: "snippet-1" },
      containerScope: "snippet",
      scopeAnchorId: "snippet-1",
    }),
    createNonSceneContextSourceDeps({
      fetchProjectContext: project,
      getSnippet: async () => snippet(content),
    }),
  );
  const focus = result.promptInput.focusSubject;
  return focus?.kind === "snippet" ? focus.body : undefined;
}

const PATHS = [
  { name: "pinned（L4）", read: pinned, fallsBackToTitle: true },
  { name: "active tab（L3）", read: activeTab, fallsBackToTitle: true },
  { name: "focus_subject", read: focusBody, fallsBackToTitle: false },
] as const;

describe("nonSceneContextSource の断片の本文", () => {
  beforeAll(() => {
    // 試験環境は未登録で、未登録の fallback は非 JSON の本文を生のまま返す。
    installSnippetBodyReader();
  });

  it.each([
    [" scene-1 ", "scene-1"],
    ["  ", null],
  ])(
    "pin・tab・焦点で一覧の hidden を除く: %s",
    async (activeSceneId, sceneId) => {
      const content =
        "<p>@手書き" +
        ["v", "h", "missing"]
          .map(
            (id) =>
              `<span data-label="旧名" data-type="mention" data-id="${id}">@旧名</span>`,
          )
          .join("") +
        "</p>";
      const check = vi
        .spyOn(visibility, "visibleCodexForAi")
        .mockResolvedValue({
          ids: ["v", "missing"],
          summaries: new Map(),
          suppressed: new Set(),
        });
      const { promptInput } = await collectNonSceneContext(
        request({
          sessionId: "s",
          activeSceneId,
          activeTab: { nodeId: "tab", contentType: "snippet" },
          scope: { kind: "snippet", snippetId: "snippet-1" },
          containerScope: "snippet",
          scopeAnchorId: "snippet-1",
        }),
        createNonSceneContextSourceDeps({
          fetchProjectContext: project,
          listCodexContextMetadata: async () =>
            [
              { id: "v", name: "今の名", contextMode: "mentioned" },
              { id: "h", name: "秘名", contextMode: "hidden" },
            ].map((e) => ({
              ...e,
              type: "character",
              projectId: "project-1",
            })) as never,
          listPinnedSnippets: async () => [
            { id: "p", title: "題", content, pinnedType: "snippet" },
          ],
          getSnippet: async (_, id) => ({ ...snippet(content), id }),
        }),
      );
      const focus = promptInput.focusSubject;
      expect
        .soft(promptInput.pinnedSnippets?.[0]?.content)
        .toBe("@手書き@今の名");
      expect.soft(promptInput.activeTabContent?.content).toBe("@手書き@今の名");
      expect
        .soft(focus?.kind === "snippet" && focus.body)
        .toBe("@手書き@今の名");
      expect(check).toHaveBeenCalledExactlyOnceWith(["v", "h", "missing"], {
        projectId: "project-1",
        sceneId,
      });
      check.mockRestore();
    },
  );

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
          await expect(path.read(raw)).resolves.toBe(
            path.fallsBackToTitle ? "題名" : "",
          );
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

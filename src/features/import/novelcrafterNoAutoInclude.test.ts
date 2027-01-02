import { strToU8, zipSync } from "fflate";
import { expect, it } from "vitest";
import type { CodexContextEntry } from "@/features/codex/api";
import { findMentionedEntries } from "@/features/codex/codexMatcher";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import {
  collectSceneContext,
  createSceneContextSourceDeps,
} from "@/features/chat/context/sources/sceneContextSource";
import { createSceneTurnContextRequest } from "@/features/chat/context/turnContextRequest";
import { fieldValueToProseMirror } from "./importApi";
import { parseNovelcrafterZip } from "./novelcrafterParser";

const importWith = (name: string, flags: Record<string, unknown>) =>
  parseNovelcrafterZip(
    zipSync({
      "characters/a-1/metadata.json": strToU8(
        JSON.stringify({
          id: name,
          attributes: { type: "character", name, ...flags },
        }),
      ),
      "characters/a-1/entry.md": strToU8(
        `---\ntype: character\nname: ${name}\n---\n${name}の概要`,
      ),
    }),
  ).codexEntries[0];

it.each([
  [{ alwaysIncludeInContext: true, noAutoInclude: true }, "always"],
  [{ doNotTrack: true, noAutoInclude: true }, "hidden"],
  [{ noAutoInclude: true }, "suppress"],
  [{ noAutoInclude: false }, "mentioned"],
  [{ noAutoInclude: "true" }, "mentioned"],
  [{}, "mentioned"],
])("書き出しの欄 %j を %s として読む", (flags, contextMode) => {
  expect(importWith("ルナ", flags).contextMode).toBe(contextMode);
});

it("会話では、noAutoInclude の項目は、名前が本文と送信文に出ても AI に渡らない", async () => {
  const now = "2026-01-01T00:00:00.000Z";
  const entries = [
    importWith("ルナ", { noAutoInclude: true }),
    importWith("ソル", {}),
  ].map(
    ({ id, name, type, summary, contextMode }): CodexContextEntry => ({
      id,
      name,
      type,
      // 取り込みは、概要を本文として保存する。
      summary: "",
      content: fieldValueToProseMirror(summary),
      contextMode,
      projectId: "project-1",
      parentId: null,
      aliases: null,
      excludedAliases: null,
      tagsCache: null,
      childrenBudget: "compact",
      sourceChatMessageId: null,
      createdAt: now,
      updatedAt: now,
      version: 0,
    }),
  );
  const text = "ルナとソルが出会う。";
  const result = await collectSceneContext(
    createSceneTurnContextRequest({
      requestId: "request-1",
      purpose: "send",
      projectId: "project-1",
      sessionId: null,
      sceneId: "scene-1",
      mode: "chat",
      route: null,
      budget: { contextWindow: 16_384, deliveryMode: "plain" },
      messages: [],
      outgoingUserMessage: text,
      mentionedSceneIds: [],
      mentionedCodexIds: [],
      // 画面は、入力欄で見つけた名前の項目も渡す。
      inputPinnedEntryIds: entries.map(({ id }) => id),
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
      sourceSnapshot: {
        scene: { id: "scene-1", title: "場面", content: text },
        project: { title: "作品", language: "ja" },
        prefetchedCodexEntries: entries,
      },
    }),
    createSceneContextSourceDeps({
      listTreeNodes: () => [],
      getTemporalResolution: () => ({
        sceneTimeIndex: buildSceneTimeIndex([]),
        resolutionMode: "reading",
      }),
      listPhases: async () => [],
      listPhaseDetailOverrides: async () => [],
      listRawDetailValues: async () => [],
      listContextDetails: async () => [],
      findMentionedEntries: async (body, targets) =>
        findMentionedEntries(body, targets),
    }),
  );
  expect(result.promptInput.codexEntries?.map(({ name }) => name)).toEqual([
    "ソル",
  ]);
  expect(JSON.stringify(result.promptInput)).toContain("ソルの概要");
  expect(JSON.stringify(result.promptInput)).not.toContain("ルナの概要");
});

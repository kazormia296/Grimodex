import { describe, expect, it, vi } from "vitest";
import * as visibility from "@/features/codex/context/codexHiddenFromAi";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { createSceneTurnContextRequest } from "../turnContextRequest";
import {
  collectSceneContext,
  createSceneContextSourceDeps,
} from "./sceneContextSource";

const NOW = "2026-01-01T00:00:00.000Z";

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

function doc(text: string): string {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}

function noteNode(
  id: string,
  title: string,
  contextMode: string,
  body: string,
): TreeNodeData {
  return {
    ...sceneNode,
    id,
    nodeType: "note",
    title,
    synopsis: `${title}の要旨`,
    content: doc(body),
    contextMode,
  };
}

function request(
  options: {
    outgoing?: string;
    excluded?: string[];
    pinned?: string[];
    mentioned?: string[];
  } = {},
) {
  return createSceneTurnContextRequest({
    requestId: "request-1",
    purpose: "live",
    projectId: "project-1",
    sessionId: null,
    sceneId: sceneNode.id,
    mode: "chat",
    route: null,
    budget: { contextWindow: 16_384, deliveryMode: "plain" },
    messages: [],
    outgoingUserMessage: options.outgoing ?? "",
    mentionedSceneIds: [],
    mentionedCodexIds: options.mentioned ?? [],
    inputPinnedEntryIds: options.pinned ?? [],
    excludedAutoEntryIds: options.excluded ?? [],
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
      scene: { id: sceneNode.id, title: "Scene", content: "Body" },
      project: { title: "Project", language: "en" },
      prefetchedCodexEntries: [],
    },
  });
}

function depsFor(nodes: TreeNodeData[]) {
  const all = [sceneNode, ...nodes];
  return createSceneContextSourceDeps({
    listTreeNodes: () => all,
    getTemporalResolution: () => ({
      sceneTimeIndex: buildSceneTimeIndex(all),
      resolutionMode: "reading",
    }),
    findMentionedEntries: async (text, targets) =>
      targets.filter((target) => text.includes(target.name)),
  });
}

describe("collectSceneContext のノートの AI コンテキスト設定", () => {
  const mentioned = noteNode(
    "mentioned",
    "言及の題",
    "mentioned",
    "言及の本文",
  );
  const always = noteNode("always", "常時の題", "always", "常時の本文");

  it("木に本文がある時も言及・常時のノートをまとめて今の場面で判定する", async () => {
    const check = vi.spyOn(visibility, "visibleCodexForAi").mockResolvedValue({
      ids: ["v"],
      summaries: new Map(),
      suppressed: new Set(),
    });
    try {
      const input = request({ outgoing: mentioned.title });
      const nodes = [mentioned, always].map((node) => ({
        ...node,
        content: JSON.stringify({
          type: "doc",
          content: ["v", "h"].map((id) => ({
            type: "mention",
            attrs: { id, label: "旧名" },
          })),
        }),
      }));
      const entries = [
        { id: "v", name: "今の名", contextMode: "mentioned" },
        { id: "h", name: "秘名", contextMode: "hidden" },
      ].map((entry) => ({
        ...entry,
        projectId: input.projectId,
        type: "character",
      }));
      const { promptInput } = await collectSceneContext(
        {
          ...input,
          sourceSnapshot: {
            ...input.sourceSnapshot,
            prefetchedCodexEntries: entries as never,
          },
        },
        depsFor(nodes),
      );
      expect(promptInput.noteEntries?.map((note) => note.content)).toEqual([
        "@今の名",
        "@今の名",
      ]);
      expect(check).toHaveBeenCalledExactlyOnceWith(["v", "h"], {
        projectId: input.projectId,
        sceneId: input.sceneId,
      });
    } finally {
      check.mockRestore();
    }
  });

  it("会話の除外に入れたノートは、言及でも常時でも選ばない（対照：除外しなければ選ぶ）", async () => {
    const outgoing = "言及の題について";
    const excluded = await collectSceneContext(
      request({ outgoing, excluded: ["mentioned", "always"] }),
      depsFor([mentioned, always]),
    );
    expect(excluded.promptInput.noteEntries ?? []).toEqual([]);
    expect(JSON.stringify(excluded.promptInput)).not.toContain("言及の本文");
    expect(JSON.stringify(excluded.promptInput)).not.toContain("常時の本文");

    const included = await collectSceneContext(
      request({ outgoing }),
      depsFor([mentioned, always]),
    );
    expect(
      (included.promptInput.noteEntries ?? []).map((note) => note.id),
    ).toEqual(expect.arrayContaining(["mentioned", "always"]));
  });

  it("ツリーの値が除外のノートは、言及・常時・固定・ID 指定のどれでも選ばない", async () => {
    const hidden = noteNode("hidden", "隠しの題", "hidden", "隠しの本文");
    const result = await collectSceneContext(
      request({
        outgoing: "隠しの題について",
        pinned: ["hidden"],
        mentioned: ["hidden"],
      }),
      depsFor([hidden]),
    );
    expect(result.promptInput.noteEntries ?? []).toEqual([]);
    expect(JSON.stringify(result.promptInput)).not.toContain("隠し");
  });
});

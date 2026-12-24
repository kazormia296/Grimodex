// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { createCodexMentionExtension } from "@/features/codex/CodexMentionExtension";
import { RubyNode } from "@/features/editor/RubyNode";
import { storedBodyLeafText } from "@/features/editor/document/readStoredBody";
import { useCodexStore } from "@/features/codex/codexStore";
import { visibleCodexForAi } from "@/features/codex/context/codexHiddenFromAi";
import { buildSystemPrompt, buildUserPrompt } from "./inlineAiApi";
import { buildInlineAiContextForSend } from "./inlineAiContext";

// 本文の言及（Mention）の名前は、AI の可視の判定に従って送信内容に出るかが決まる。
// 判定の正本は codexHiddenFromAi（visibleCodexForAi）。

const h = vi.hoisted(() => ({
  rows: [] as Array<{
    id: string;
    summary: string | null;
    contextMode: string;
  }>,
}));

vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: async () => [],
}));
vi.mock("@/db/client", async () => {
  const { codexEntries } = await import("@/db/schema");
  const query = () => {
    let table: unknown;
    const chain: Record<string, unknown> = {
      from: (t: unknown) => {
        table = t;
        return chain;
      },
      where: () => chain,
      then: (
        resolve: (v: unknown[]) => unknown,
        reject: (r: unknown) => unknown,
      ) =>
        Promise.resolve(table === codexEntries ? h.rows : []).then(
          resolve,
          reject,
        ),
    };
    return chain;
  };
  return { db: { select: query } };
});

type CodexState = ReturnType<typeof useCodexStore.getState>;

const VISIBLE = {
  id: "a",
  name: "朝霧アオイ",
  summary: "勇敢な騎士",
  contextMode: "mentioned",
};
const HIDDEN = {
  id: "b",
  name: "深雪ルカ",
  summary: "作者が秘匿した要約",
  contextMode: "hidden",
};
const ENTRIES = [VISIBLE, HIDDEN];

const SCENE_DOC: JSONContent = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "朝の光が差す街角で、" },
        {
          type: "mention",
          attrs: {
            id: VISIBLE.id,
            label: VISIBLE.name,
            role: "mentioned",
            kind: "codex",
          },
        },
        { type: "text", text: "と" },
        {
          type: "mention",
          attrs: {
            id: HIDDEN.id,
            label: HIDDEN.name,
            role: "mentioned",
            kind: "codex",
          },
        },
        { type: "text", text: "は足を止めた。" },
      ],
    },
  ],
};

const command = {
  id: "rewrite",
  label: "Rewrite",
  description: "",
  mode: "replace",
  needsSelection: true,
} as const;

describe("インライン AI の送信内容（シーン本文の言及）", () => {
  beforeEach(() => {
    h.rows = ENTRIES.map(({ id, summary, contextMode }) => ({
      id,
      summary,
      contextMode,
    }));
    useCodexStore.setState({
      entries: ENTRIES as unknown as CodexState["entries"],
      completionTargets: ENTRIES.map(({ id, name, contextMode }) => ({
        id,
        name,
        type: "character",
        aliases: null,
        excludedAliases: null,
        contextMode,
      })),
    });
  });

  afterEach(() => {
    useCodexStore.setState({ entries: [], completionTargets: [] });
    h.rows = [];
  });

  it("言及の名前は AI の可視の判定に従う", async () => {
    const editor = new Editor({
      extensions: [StarterKit, createCodexMentionExtension(() => {})],
      content: SCENE_DOC,
    });
    try {
      // 前提：mention 2 件とも schema 登録済みで、本文に残存。
      // 未登録だと本文が空の doc に化け、以降の確認が空回りする。
      const mentionIds: string[] = [];
      editor.state.doc.descendants((node) => {
        if (node.type.name === "mention")
          mentionIds.push(String(node.attrs.id));
      });
      expect(mentionIds).toEqual([VISIBLE.id, HIDDEN.id]);
      expect(JSON.stringify(editor.getJSON())).toContain(HIDDEN.name);
      // 前提：判定の正本は、a を可視、b を非可視と返す（DB の mock と store の設定が効いている）。
      const visible = await visibleCodexForAi([VISIBLE.id, HIDDEN.id], {
        projectId: "p1",
        sceneId: "scene-1",
      });
      expect(visible.ids).toEqual([VISIBLE.id]);

      const ctx = await buildInlineAiContextForSend({
        editor,
        projectTitle: "P",
        sceneTitle: "S",
        matchedCodexIds: [VISIBLE.id, HIDDEN.id],
        codexEntries: ENTRIES,
        projectId: "p1",
        sceneId: "scene-1",
      });
      const sent = `${buildSystemPrompt(command, ctx)}\n${buildUserPrompt(command, ctx)}`;

      // 前提：地の文と、可視の項目の名前は本文の欄に出る（対照）。
      expect(ctx.sceneText).toContain("朝の光が差す街角で、");
      expect(ctx.sceneText).toContain("は足を止めた。");
      expect(ctx.sceneText).toContain(VISIBLE.name);

      // 本命：AI に見せない項目の名前は、送信内容のどの欄にも出ない。
      const fieldsWithHiddenName = Object.entries(ctx)
        .filter(([, value]) =>
          (JSON.stringify(value) ?? "").includes(HIDDEN.name),
        )
        .map(([key]) => key);
      expect(fieldsWithHiddenName).toEqual([]);
      expect(sent).not.toContain(HIDDEN.name);
    } finally {
      editor.destroy();
    }
  });

  it("本文の言及だけの項目は名前を出し、要約は送らない（要約の対象は検出済みの項目だけ）", async () => {
    const editor = new Editor({
      extensions: [StarterKit, createCodexMentionExtension(() => {})],
      content: SCENE_DOC,
    });
    try {
      const ctx = await buildInlineAiContextForSend({
        editor,
        projectTitle: "P",
        sceneTitle: "S",
        matchedCodexIds: [],
        codexEntries: ENTRIES,
        projectId: "p1",
        sceneId: "scene-1",
      });
      expect(ctx.sceneText).toContain(VISIBLE.name);
      expect(ctx.codexSummaries).toBe("");
    } finally {
      editor.destroy();
    }
  });

  it("言及もルビも無ければ、本文は変える前の editor.getText() と 1 字も違わない（段落の区切りを含む）", async () => {
    const editor = new Editor({
      extensions: [StarterKit, createCodexMentionExtension(() => {})],
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "朝の光が差す街角で、深雪が立つ。" },
            ],
          },
          {
            type: "paragraph",
            content: [{ type: "text", text: "二段落目。" }],
          },
        ],
      },
    });
    try {
      const ctx = await buildInlineAiContextForSend({
        editor,
        projectTitle: "P",
        sceneTitle: "S",
        matchedCodexIds: [VISIBLE.id],
        codexEntries: ENTRIES,
        projectId: "p1",
        sceneId: "scene-1",
      });
      // 対照：言及の無い本文は、変える前の editor.getText() と同じ。段落の区切りは "\n\n"。
      expect(ctx.sceneText).toBe(editor.getText());
      expect(ctx.sceneText).toContain("\n\n二段落目。");
    } finally {
      editor.destroy();
    }
  });

  it("ルビは元の語だけを、本文・選択・カーソル周辺の送る文に入れ、読みは入れない", async () => {
    const editor = new Editor({
      extensions: [StarterKit, RubyNode, createCodexMentionExtension(() => {})],
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "朝の光が差す街角で、" },
              { type: "ruby", attrs: { base: "深雪", annotation: "みゆき" } },
              { type: "text", text: "が立つ。" },
            ],
          },
          {
            type: "paragraph",
            content: [{ type: "text", text: "二段落目。" }],
          },
        ],
      },
    });
    const input = {
      editor,
      projectTitle: "P",
      sceneTitle: "S",
      matchedCodexIds: [],
      codexEntries: ENTRIES,
      projectId: "p1",
      sceneId: "scene-1",
    };
    try {
      // 対照：ルビの文字は、本文の読み取り（storedBodyLeafText）と同じ元の語だけ。
      const ruby = storedBodyLeafText("ruby", {
        base: "深雪",
        annotation: "みゆき",
      });
      expect(ruby).toBe("深雪");

      // 選択なし（ルビの直後にカーソル）。本文は段落の区切り "\n\n" のまま。
      editor.commands.setTextSelection(12);
      const cursor = await buildInlineAiContextForSend(input);
      expect(cursor.sceneText).toBe(
        `朝の光が差す街角で、${ruby}が立つ。\n\n二段落目。`,
      );
      expect(cursor.cursorContext).toBe(
        `朝の光が差す街角で、${ruby}【カーソル】が立つ。\n二段落目。`,
      );
      expect(cursor.selectedText).toBeUndefined();
      expect(JSON.stringify(cursor)).not.toContain("みゆき");

      // 選択あり（最初の段落の本文すべて）。
      editor.commands.setTextSelection({ from: 1, to: 16 });
      const selected = await buildInlineAiContextForSend(input);
      expect(selected.selectedText).toBe(`朝の光が差す街角で、${ruby}が立つ。`);
      expect(selected.cursorContext).toBeUndefined();
      expect(JSON.stringify(selected)).not.toContain("みゆき");
    } finally {
      editor.destroy();
    }
  });

  it("名前は全件を持つ一覧から引く（一覧の絞り込みに無い見せてよい項目も、今の名前を送る）", async () => {
    const SHOWN = {
      id: "d",
      name: "星乃ミツ",
      summary: "夜空の観測者",
      contextMode: "mentioned",
    };
    h.rows = [
      ...h.rows,
      { id: SHOWN.id, summary: SHOWN.summary, contextMode: SHOWN.contextMode },
    ];
    // SHOWN は一覧（entries）には無く、全件の一覧（completionTargets）と判定にだけある。
    useCodexStore.setState({
      entries: [],
      completionTargets: [...ENTRIES, SHOWN].map(
        ({ id, name, contextMode }) => ({
          id,
          name,
          type: "character",
          aliases: null,
          excludedAliases: null,
          contextMode,
        }),
      ) as unknown as CodexState["completionTargets"],
    });
    const editor = new Editor({
      extensions: [StarterKit, createCodexMentionExtension(() => {})],
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "夜空の下で" },
              {
                type: "mention",
                attrs: {
                  id: SHOWN.id,
                  label: "ホシ旧名",
                  role: "mentioned",
                  kind: "codex",
                },
              },
              { type: "text", text: "を見上げる。" },
            ],
          },
        ],
      },
    });
    try {
      const sent = await buildInlineAiContextForSend({
        editor,
        projectTitle: "P",
        sceneTitle: "S",
        matchedCodexIds: [],
        codexEntries: [],
        projectId: "p1",
        sceneId: "scene-1",
      });
      expect(sent.sceneText).toBe("夜空の下で@星乃ミツを見上げる。");
    } finally {
      editor.destroy();
    }
  });
});

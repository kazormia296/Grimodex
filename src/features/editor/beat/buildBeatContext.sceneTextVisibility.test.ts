// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import type { CodexEntry, CodexMatchRow } from "@/features/codex/api";
import { useCodexStore } from "@/features/codex/codexStore";
import {
  AiVisibilityUnconfirmedError,
  confirmCodexSummaries,
} from "@/features/codex/context/codexExclusionCheck";
import { visibleCodexForAi } from "@/features/codex/context/codexHiddenFromAi";
import { useCodexHighlightStore } from "@/features/editor/codexHighlightStore";
import { getEditorExtensions } from "@/features/editor/extensions";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { buildBeatContextForGeneration } from "./buildBeatContext";
import { buildBeatMessages } from "./beatPromptBuilder";

// ビートへ送る場面本文（ビートより前）の言及とルビ。言及の名前は AI の可視の判定に従い、
// ルビは元の語だけを送る。言及もルビも無い部分の文字は、従来の出力（改行と空白の区切り）のまま。

interface FakeRow {
  id: string;
  summary: string | null;
  contextMode: string;
}

const h = vi.hoisted(() => ({
  rows: [] as FakeRow[],
  failRead: false,
}));

vi.mock("@/features/project/api", () => ({
  getProject: vi.fn(() => Promise.resolve({ language: "ja" })),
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
      ) => {
        // 読み込みの失敗（判定を確かめられない場合）を再現する。
        if (h.failRead)
          return Promise.reject(new Error("読み込みに失敗")).then(
            resolve,
            reject,
          );
        return Promise.resolve(table === codexEntries ? h.rows : []).then(
          resolve,
          reject,
        );
      },
    };
    return chain;
  };
  return { db: { select: query } };
});

// 言及の保存 label は今の名前と別の文字にしておく（送られた文字が今の名前か保存 label かを区別する）。
const VISIBLE = {
  id: "a",
  name: "朝霧アオイ",
  label: "アオイ旧名",
  summary: "勇敢な騎士",
  contextMode: "mentioned",
};
const HIDDEN = {
  id: "b",
  name: "深雪ルカ",
  label: "ルカ旧名",
  summary: "作者が秘匿した要約",
  contextMode: "hidden",
};
// 判定では可視だが、codex の一覧（store）に名前が無い項目。
const UNNAMED = {
  id: "c",
  name: "",
  label: "ホシ旧名",
  summary: "星の観測者",
  contextMode: "mentioned",
};
const STORE_ENTRIES = [VISIBLE, HIDDEN];
const ROWS = [VISIBLE, HIDDEN, UNNAMED];

// 全件の一覧（completionTargets）の行。名前は今の名前を入れる。
function toMatchRow(entry: { id: string; name: string }): CodexMatchRow {
  return {
    id: entry.id,
    name: entry.name,
    type: "character",
    aliases: "[]",
    excludedAliases: "[]",
  } as CodexMatchRow;
}

function makeEntry(entry: typeof VISIBLE): CodexEntry {
  return {
    id: entry.id,
    projectId: "p1",
    parentId: null,
    type: "character",
    name: entry.name,
    summary: entry.summary,
    content: "{}",
    icon: null,
    aliases: "[]",
    excludedAliases: "[]",
    tagsCache: null,
    contextMode: entry.contextMode,
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
  } as CodexEntry;
}

const scene = {
  id: "scene-1",
  projectId: "p1",
  parentId: null,
  nodeType: "scene" as const,
  title: "場面",
  synopsis: null,
  intent: null,
  sortOrder: "a0",
  status: null,
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  charCount: 0,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
};

// ビートより前の本文。ルビ・可視の言及・非公開の言及・名前の無い言及・場面の言及を 1 つずつ含む。
const SCENE_BEFORE_BEAT: JSONContent[] = [
  {
    type: "paragraph",
    content: [
      { type: "text", text: "朝の光が差す街角で、" },
      { type: "ruby", attrs: { base: "霧", annotation: "きり" } },
      { type: "text", text: "が立つ。" },
    ],
  },
  {
    type: "paragraph",
    content: [
      { type: "text", text: "アオイは" },
      {
        type: "mention",
        attrs: { id: VISIBLE.id, label: VISIBLE.label, role: "mentioned" },
      },
      { type: "text", text: "を見る。" },
    ],
  },
  {
    type: "paragraph",
    content: [
      {
        type: "mention",
        attrs: { id: HIDDEN.id, label: HIDDEN.label, role: "mentioned" },
      },
      { type: "text", text: "が遠くで笑う。" },
    ],
  },
  {
    type: "paragraph",
    content: [
      {
        type: "mention",
        attrs: { id: UNNAMED.id, label: UNNAMED.label, role: "mentioned" },
      },
      { type: "text", text: "は黙る。" },
    ],
  },
  {
    type: "paragraph",
    content: [
      { type: "text", text: "時計が" },
      { type: "mention", attrs: { id: "s9", label: "旧場面", kind: "scene" } },
      { type: "text", text: "を指す。" },
    ],
  },
];

// 送る文：ルビは元の語、可視の言及は今の名前、非公開と名前の無い言及は空、場面の言及は従来どおり空白 1 字。
const SCENE_TEXT_EXPECTED =
  "朝の光が差す街角で、霧が立つ。\nアオイは@朝霧アオイを見る。\nが遠くで笑う。\nは黙る。\n時計が を指す。";
// 判定を確かめられない時の送る文：Codex の言及は全部空。ルビと場面の言及の扱いは同じ。
const SCENE_TEXT_UNCONFIRMED =
  "朝の光が差す街角で、霧が立つ。\nアオイはを見る。\nが遠くで笑う。\nは黙る。\n時計が を指す。";

function createSceneWithBeat(
  sceneContent: JSONContent[],
  beatContent: JSONContent[],
): Editor {
  return new Editor({
    extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
    content: {
      type: "doc",
      content: [
        ...sceneContent,
        {
          type: "sceneBeat",
          attrs: { id: "b1", beatType: "free", pov: null, collapsed: false },
          content: beatContent,
        },
      ],
    },
  });
}

/** ビート（sceneBeat）の文書内の位置。送る場面本文は、この位置より前の範囲。 */
function beatPosOf(editor: Editor): number {
  let pos = -1;
  editor.state.doc.descendants((node, nodePos) => {
    if (pos < 0 && node.type.name === "sceneBeat") pos = nodePos;
    return true;
  });
  return pos;
}

describe("ビートへ送る場面本文の言及とルビ", () => {
  beforeEach(() => {
    h.rows = ROWS.map(({ id, summary, contextMode }) => ({
      id,
      summary,
      contextMode,
    }));
    useCodexStore.setState({
      entries: STORE_ENTRIES.map(makeEntry),
      completionTargets: STORE_ENTRIES.map(toMatchRow),
    });
    useWorkspaceStore.setState({ activeWorkspaceName: "テスト作品" });
    useTreeStore.setState({ nodes: [scene] });
    useCodexHighlightStore.setState({ matchedEntryIds: [] });
  });

  afterEach(() => {
    h.failRead = false;
    useCodexStore.setState({ entries: [], completionTargets: [] });
    useTreeStore.setState({ nodes: [] });
    h.rows = [];
  });

  it("ルビは元の語だけ、言及は見せてよい項目の今の名前だけ、ほかの文字は従来どおりに送る", async () => {
    const editor = createSceneWithBeat(SCENE_BEFORE_BEAT, [
      { type: "text", text: "次の場面へ移る。" },
    ]);
    try {
      // 前提：ビートより前の節に、ルビと 4 個の言及（codex 3・場面 1）が実在する。
      const leaves: string[] = [];
      editor.state.doc.nodesBetween(0, beatPosOf(editor), (node) => {
        if (node.type.name === "ruby")
          leaves.push(`ruby:${String(node.attrs.base)}`);
        if (node.type.name === "mention")
          leaves.push(`mention:${String(node.attrs.id)}`);
        return true;
      });
      expect(leaves).toEqual([
        "ruby:霧",
        "mention:a",
        "mention:b",
        "mention:c",
        "mention:s9",
      ]);

      // 前提：判定の正本は a・c を可視、b を非可視と返す。
      const visible = await visibleCodexForAi(
        [VISIBLE.id, HIDDEN.id, UNNAMED.id],
        { projectId: "p1", sceneId: "scene-1" },
      );
      expect(visible.ids).toEqual([VISIBLE.id, UNNAMED.id]);

      const result = await buildBeatContextForGeneration(
        editor,
        "b1",
        "scene-1",
        "p1",
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const ctx = result.ctx;

      // 本命：送る場面本文の文字は、期待どおり。
      expect(ctx.sceneTextSoFar).toBe(SCENE_TEXT_EXPECTED);

      // 送る内容の全体にも、見せない項目の名前と保存 label は出ない。
      const messages = buildBeatMessages({
        instructions: ctx.instructions,
        beatType: ctx.beatType,
        projectTitle: ctx.projectTitle,
        sceneTitle: ctx.sceneTitle,
        sceneTextSoFar: ctx.sceneTextSoFar,
        povName: ctx.povName,
        lang: ctx.lang,
        codexSummaries: ctx.codexSummaries,
        customInstruction: "",
      });
      const sent = messages.map((message) => message.content).join("\n");
      for (const hiddenText of [
        HIDDEN.name,
        HIDDEN.label,
        UNNAMED.label,
        VISIBLE.label,
        "旧場面",
      ]) {
        expect(sent).not.toContain(hiddenText);
      }

      // 名前を出した言及（a）だけが、送信の直前の照合の材料に入る。
      const sources = ctx.codexSources;
      expect(sources?.mentionIds).toEqual([VISIBLE.id]);
      if (!sources) return;
      await expect(confirmCodexSummaries(sources)).resolves.toBeTypeOf(
        "function",
      );
      // 渡した後に非公開へ変えたら、送らない。
      h.rows = h.rows.map((row) =>
        row.id === VISIBLE.id ? { ...row, contextMode: "hidden" } : row,
      );
      await expect(confirmCodexSummaries(sources)).rejects.toBeInstanceOf(
        AiVisibilityUnconfirmedError,
      );
    } finally {
      editor.destroy();
    }
  });

  it("言及もルビも無い場面本文は、従来の出力（改行と空白の区切り）と 1 字も違わない", async () => {
    const editor = createSceneWithBeat(
      [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "一行目" },
            { type: "hardBreak" },
            { type: "text", text: "二行目。" },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "二段落目。" }] },
      ],
      [{ type: "text", text: "足を止める。" }],
    );
    try {
      const beatPos = beatPosOf(editor);
      // 前提：空白に置き換わる leaf（改行）が、ビートより前の節にある。
      const hardBreaks: string[] = [];
      editor.state.doc.nodesBetween(0, beatPos, (node) => {
        if (node.type.name === "hardBreak") hardBreaks.push(node.type.name);
        return true;
      });
      expect(hardBreaks).toHaveLength(1);

      const result = await buildBeatContextForGeneration(
        editor,
        "b1",
        "scene-1",
        "p1",
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // 対照：変える前の計算（区切り "\n"、leaf は空白）と同じ。
      expect(result.ctx.sceneTextSoFar).toBe(
        editor.state.doc.textBetween(0, beatPos, "\n", " "),
      );
      expect(result.ctx.sceneTextSoFar).toBe("一行目 二行目。\n二段落目。");
      expect(result.ctx.codexSources).toBeNull();
    } finally {
      editor.destroy();
    }
  });

  it("判定を確かめられない時は、言及の名前を出さず、照合の材料も持たない", async () => {
    const editor = createSceneWithBeat(SCENE_BEFORE_BEAT, [
      { type: "text", text: "次の場面へ移る。" },
    ]);
    h.failRead = true;
    try {
      // 前提：読み込みに失敗すると、判定は可視の項目を 1 つも返さない。
      const visible = await visibleCodexForAi(
        [VISIBLE.id, HIDDEN.id, UNNAMED.id],
        { projectId: "p1", sceneId: "scene-1" },
      );
      expect(visible.ids).toEqual([]);

      const result = await buildBeatContextForGeneration(
        editor,
        "b1",
        "scene-1",
        "p1",
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // ルビ（元の語）は判定に依らない。言及は名前を確かめられないので空になる。
      expect(result.ctx.sceneTextSoFar).toBe(SCENE_TEXT_UNCONFIRMED);
      expect(result.ctx.sceneTextSoFar).not.toContain(VISIBLE.name);
      expect(result.ctx.codexSources).toBeNull();
    } finally {
      h.failRead = false;
      editor.destroy();
    }
  });

  it("一覧の絞り込みに無い見せてよい項目も、全件の一覧から今の名前を出す", async () => {
    // D は一覧（entries）には無く、全件の一覧（completionTargets）と判定にだけある。
    const SHOWN = {
      id: "d",
      name: "星乃ミツ",
      label: "ホシ旧名2",
      summary: "夜空の観測者",
      contextMode: "mentioned",
    };
    h.rows = [
      ...h.rows,
      { id: SHOWN.id, summary: SHOWN.summary, contextMode: SHOWN.contextMode },
    ];
    useCodexStore.setState({
      entries: STORE_ENTRIES.map(makeEntry),
      completionTargets: [...STORE_ENTRIES, SHOWN].map(toMatchRow),
    });
    const editor = createSceneWithBeat(
      [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "夜空の下で" },
            {
              type: "mention",
              attrs: { id: SHOWN.id, label: SHOWN.label, role: "mentioned" },
            },
            { type: "text", text: "を見上げる。" },
          ],
        },
      ],
      [
        { type: "text", text: "次の場面へ移る。" },
        {
          type: "mention",
          attrs: { id: SHOWN.id, label: SHOWN.label, role: "mentioned" },
        },
      ],
    );
    try {
      // 前提：D は一覧（entries）に無く、全件の一覧（completionTargets）にある。
      expect(useCodexStore.getState().entries.map((e) => e.id)).not.toContain(
        SHOWN.id,
      );
      expect(
        useCodexStore.getState().completionTargets.map((t) => t.id),
      ).toContain(SHOWN.id);

      const result = await buildBeatContextForGeneration(
        editor,
        "b1",
        "scene-1",
        "p1",
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.ctx.sceneTextSoFar).toBe("夜空の下で@星乃ミツを見上げる。");
      expect(result.ctx.instructions).toBe("次の場面へ移る。@星乃ミツ");
      expect(result.ctx.codexSources?.mentionIds).toEqual([SHOWN.id]);
    } finally {
      editor.destroy();
    }
  });
});

// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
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

// ビートの指示に入る本文の言及（Mention）の名前は、AI の可視の判定に従って送信内容に出るかが決まる。
// 送信内容は generateBeatOnce と同じ組立（buildBeatContextForGeneration → buildBeatMessages）で作る。

interface FakeRow {
  id: string;
  summary: string | null;
  contextMode: string;
}

const h = vi.hoisted(() => ({
  rows: [] as FakeRow[],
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

function createEditorWithBeat(content: Record<string, unknown>[]) {
  const editor = new Editor({
    extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
    content: "<p>シーン冒頭の文。</p>",
  });
  editor
    .chain()
    .focus("end")
    .insertContent({
      type: "sceneBeat",
      attrs: { id: "b1", beatType: "free", pov: null, collapsed: false },
      content,
    })
    .run();
  return editor;
}

const BEAT_CONTENT = [
  { type: "text", text: "朝の光が差す街角で、" },
  {
    type: "mention",
    attrs: { id: VISIBLE.id, label: VISIBLE.name, role: "mentioned" },
  },
  { type: "text", text: "と" },
  {
    type: "mention",
    attrs: { id: HIDDEN.id, label: HIDDEN.name, role: "mentioned" },
  },
  { type: "text", text: "は足を止める。" },
];

describe("ビートの指示（本文の言及）の送信内容", () => {
  beforeEach(() => {
    h.rows = ENTRIES.map(({ id, summary, contextMode }) => ({
      id,
      summary,
      contextMode,
    }));
    useCodexStore.setState({
      entries: ENTRIES.map(makeEntry),
      completionTargets: ENTRIES.map(toMatchRow),
    });
    useWorkspaceStore.setState({ activeWorkspaceName: "テスト作品" });
    useTreeStore.setState({ nodes: [scene] });
    useCodexHighlightStore.setState({ matchedEntryIds: [] });
  });

  afterEach(() => {
    useCodexStore.setState({ entries: [], completionTargets: [] });
    useTreeStore.setState({ nodes: [] });
    h.rows = [];
  });

  it("言及の名前は AI の可視の判定に従う", async () => {
    const editor = createEditorWithBeat(BEAT_CONTENT);
    try {
      // 前提：mention 2 件とも schema 登録済みで、beat 本文に残存。
      // 未登録だと本文が空の節に化け、以降の確認が空回りする。
      const mentionIds: string[] = [];
      editor.state.doc.descendants((node) => {
        if (node.type.name === "mention")
          mentionIds.push(String(node.attrs.id));
      });
      expect(mentionIds).toEqual([VISIBLE.id, HIDDEN.id]);

      // 前提：判定の正本は、a を可視、b を非可視と返す。
      const visible = await visibleCodexForAi([VISIBLE.id, HIDDEN.id], {
        projectId: "p1",
        sceneId: "scene-1",
      });
      expect(visible.ids).toEqual([VISIBLE.id]);

      const result = await buildBeatContextForGeneration(
        editor,
        "b1",
        "scene-1",
        "p1",
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const ctx = result.ctx;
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

      // 前提：ビートの指示には地の文と、可視の項目の名前が出る（対照）。
      expect(ctx.instructions).toContain("朝の光が差す街角で、");
      expect(ctx.instructions).toContain(VISIBLE.name);

      // 本命：AI に見せない項目の名前は、AI へ送る欄のどこにも出ない。
      // ctx には codexEntries など AI へ送らない欄もあるので、送る欄だけを見る。
      const aiFields = {
        instructions: ctx.instructions,
        codexSummaries: ctx.codexSummaries,
        sceneTextSoFar: ctx.sceneTextSoFar,
        povName: ctx.povName,
        projectTitle: ctx.projectTitle,
        sceneTitle: ctx.sceneTitle,
      };
      const fieldsWithHiddenName = Object.entries(aiFields)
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

  it("言及の無い指示は、指示の文をそのまま渡す", async () => {
    const editor = createEditorWithBeat([
      { type: "text", text: "朝の光が差す街角で、足を止める。" },
    ]);
    try {
      const result = await buildBeatContextForGeneration(
        editor,
        "b1",
        "scene-1",
        "p1",
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.ctx.instructions).toBe("朝の光が差す街角で、足を止める。");
    } finally {
      editor.destroy();
    }
  });

  it("名前を出した言及は送る直前の照合の材料を持ち、非公開へ変われば止まる", async () => {
    const editor = createEditorWithBeat(BEAT_CONTENT);
    try {
      const result = await buildBeatContextForGeneration(
        editor,
        "b1",
        "scene-1",
        "p1",
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const sources = result.ctx.codexSources;
      // 名前を出したのは可視の言及だけ。材料はその id だけを持つ。
      expect(sources?.mentionIds).toEqual([VISIBLE.id]);
      if (!sources) return;
      // 渡した時点で可視のままなら、照合は通る。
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

  it("非公開の項目の言及だけなら、名前を出さず照合の材料も持たない", async () => {
    const editor = createEditorWithBeat([
      { type: "text", text: "朝の光が差す街角で、" },
      {
        type: "mention",
        attrs: { id: HIDDEN.id, label: HIDDEN.name, role: "mentioned" },
      },
      { type: "text", text: "は足を止める。" },
    ]);
    try {
      const result = await buildBeatContextForGeneration(
        editor,
        "b1",
        "scene-1",
        "p1",
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.ctx.codexSources).toBeNull();
      expect(result.ctx.instructions).toBe(
        "朝の光が差す街角で、は足を止める。",
      );
    } finally {
      editor.destroy();
    }
  });

  it("非公開の言及だけの指示は、空の指示として扱い、送らない", async () => {
    const editor = createEditorWithBeat([
      {
        type: "mention",
        attrs: { id: HIDDEN.id, label: HIDDEN.name, role: "mentioned" },
      },
    ]);
    try {
      const result = await buildBeatContextForGeneration(
        editor,
        "b1",
        "scene-1",
        "p1",
      );
      // 名前を出せる言及が無く、指示の文が空になる。生成も再生成も始めない。
      expect(result).toEqual({ ok: false, reason: "empty-instructions" });
    } finally {
      editor.destroy();
    }
  });
});

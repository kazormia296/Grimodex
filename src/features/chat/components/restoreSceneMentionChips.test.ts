// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { createChatMentionExtension } from "../extensions/ChatMentionExtension";
import { getChatInputExtensions } from "../extensions/chatInputExtensions";
import { restoreSceneMentionChips } from "./ChatInput";

function makeScene(id: string, title: string, sortOrder: string): TreeNodeData {
  return {
    id,
    projectId: "p1",
    parentId: null,
    nodeType: "scene",
    title,
    sortOrder,
    synopsis: null,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    charCount: null,
    wordCount: null,
    labels: [],
    pov: null,
    location: null,
  } as unknown as TreeNodeData;
}

function makeEditor() {
  return new Editor({
    extensions: getChatInputExtensions({
      placeholder: "",
      onSubmit: async () => true,
      onStop: () => {},
      setMentionPopup: () => {},
      setCommandPopup: () => {},
    }),
  });
}

it("@ 候補は場面50件の後に木の順でノート20件を並べ、題で絞ってから上限を適用する", async () => {
  const scenes = Array.from({ length: 51 }, (_, i) =>
    makeScene(`s${i}`, `場面${i}`, `s${i}`),
  );
  const notes = Array.from({ length: 21 }, (_, i) => ({
    ...makeScene(`n${i}`, `資料${i}`, `b${String(i).padStart(2, "0")}`),
    nodeType: "note" as const,
  }));
  const nested = {
    ...makeScene("nested", "資料ABC", "z0"),
    parentId: "folder",
    nodeType: "note" as const,
    contextMode: "suppress",
  };
  useTreeStore.setState({
    scenes,
    nodes: [
      ...scenes,
      ...notes.slice().reverse(),
      { ...makeScene("folder", "資料ABC", "a0"), nodeType: "folder" },
      { ...nested, id: "hidden", sortOrder: "a1", contextMode: "hidden" },
      nested,
    ],
  });
  const { suggestion } = createChatMentionExtension(() => {}).options;
  const items = (query: string) =>
    suggestion.items!({
      query,
      editor: null as never,
      signal: undefined as never,
    });
  expect((await items("")).map(({ id }) => id)).toEqual([
    ...scenes.slice(0, 50).map(({ id }) => id),
    nested.id,
    ...notes.slice(0, 19).map(({ id }) => id),
  ]);
  expect(await items("abc")).toEqual([
    { kind: "scene", id: nested.id, name: nested.title, typeLabel: "note" },
  ]);
  expect(await items("資料20")).toMatchObject([{ id: "n20" }]);
});

describe("restoreSceneMentionChips", () => {
  beforeEach(() => {
    useTreeStore.setState({
      nodes: [
        makeScene("s1", "出会いの場面", "a0"),
        makeScene("s2", "別れの場面", "a1"),
      ],
      scenes: [
        { id: "s1", title: "出会いの場面", sortOrder: "a0" },
        { id: "s2", title: "別れの場面", sortOrder: "a1" },
      ],
    });
  });

  it("plain text `@Title` を mention ノードに置換する", () => {
    const editor = makeEditor();
    editor.commands.setContent("確認したいのは @出会いの場面 の流れ");

    restoreSceneMentionChips(editor, ["s1"]);

    let mentionAttrs: Record<string, unknown> | null = null;
    const plainTextSegments: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === "mention") mentionAttrs = node.attrs;
      if (node.isText && node.text) plainTextSegments.push(node.text);
    });
    expect(mentionAttrs).toMatchObject({
      id: "s1",
      label: "出会いの場面",
      kind: "scene",
    });
    // plain text 側には `@出会いの場面` の文字列は残っていない (mention ノード化された)
    expect(plainTextSegments.join("")).not.toContain("@出会いの場面");
    editor.destroy();
  });

  it("ノートの現在の題だけを場面と同じ chip に戻し、旧題・削除済み・フォルダは文字のまま残す", () => {
    useTreeStore.setState({
      nodes: [
        { ...makeScene("note", "新しい題", "a0"), nodeType: "note" },
        { ...makeScene("renamed", "変更後", "a1"), nodeType: "note" },
        { ...makeScene("folder", "章", "a2"), nodeType: "folder" },
      ],
    });
    const editor = makeEditor();
    editor.commands.setContent("@新しい題 @旧題 @削除済み @章");
    restoreSceneMentionChips(editor, ["note", "renamed", "deleted", "folder"]);
    const mentions: unknown[] = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === "mention") mentions.push(node.attrs);
    });
    expect(mentions).toMatchObject([
      { id: "note", label: "新しい題", kind: "scene" },
    ]);
    expect(editor.state.doc.textContent).toContain("@旧題 @削除済み @章");
    editor.destroy();
  });

  it("ID と数の違う [mention] は人物などとの区別がつかないので置換しない", () => {
    const editor = makeEditor();
    editor.commands.setContent("[mention] と [mention]");
    const before = editor.getJSON();
    restoreSceneMentionChips(editor, ["s1"]);
    expect(editor.getJSON()).toEqual(before);
    editor.destroy();
  });

  it("tree から消えた scene id は黙って無視する", () => {
    const editor = makeEditor();
    editor.commands.setContent("@消えた場面 を確認");

    restoreSceneMentionChips(editor, ["ghost-id"]);

    let hasMention = false;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "mention") hasMention = true;
    });
    expect(hasMention).toBe(false);
    editor.destroy();
  });

  it("複数の scene id を個別に復元する", () => {
    const editor = makeEditor();
    editor.commands.setContent(
      "@出会いの場面 から @別れの場面 までの流れを整理",
    );

    restoreSceneMentionChips(editor, ["s1", "s2"]);

    const mentionIds: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === "mention") mentionIds.push(node.attrs.id);
    });
    expect(mentionIds).toEqual(["s1", "s2"]);
    editor.destroy();
  });

  it("doc に Title が出現しない id は何もしない", () => {
    const editor = makeEditor();
    editor.commands.setContent("ただの質問です");

    restoreSceneMentionChips(editor, ["s1"]);

    let hasMention = false;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "mention") hasMention = true;
    });
    expect(hasMention).toBe(false);
    expect(editor.getText().trim()).toBe("ただの質問です");
    editor.destroy();
  });

  it("editor.schema に mention が無い場合は何もしない", () => {
    // chat 拡張無しのエディタ (StarterKit のみ) を擬似。
    // schema に mention が存在しないので restoreSceneMentionChips は
    // 早期 return し、doc は変更されない。
    const editor = new Editor({ extensions: [StarterKit] });
    editor.commands.setContent("@出会いの場面 を確認");
    const beforeJson = JSON.stringify(editor.getJSON());
    restoreSceneMentionChips(editor, ["s1"]);
    expect(JSON.stringify(editor.getJSON())).toBe(beforeJson);
    editor.destroy();
  });
});

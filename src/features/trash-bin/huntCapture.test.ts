// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import type { CodexEntry } from "@/features/codex/api";
import { RubyNode, getDocText } from "@/features/editor/RubyNode";
import { captureCodexDeletion, captureSceneDeletion } from "./captureHooks";
import {
  useTrashBinStore,
  _resetTrashBinLifecycleForTests,
} from "./trashBinStore";
import type { TrashItemInput } from "./types";

vi.mock("./api", () => ({
  createTrashItem: async (data: TrashItemInput, meta: { id: string }) => ({
    ...data,
    ...meta,
  }),
}));

const linkSnapshot = { receiptId: "receipt", count: 0, unreadable: 0 };
const icon =
  "data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/vuUAAA=";
const notes =
  '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"MEMO"}]}]}';
const base: CodexEntry = {
  id: "cx",
  projectId: "p",
  type: "character",
  name: "A",
  parentId: null,
  aliases: "[]",
  excludedAliases: "[]",
  readings: "{}",
  summary: null,
  content: "{}",
  icon: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: null,
  version: 1,
  createdAt: "2026-08-01",
  updatedAt: "2026-08-01",
};

beforeEach(() => {
  vi.useFakeTimers();
  useTrashBinStore.getState().resetForProject("p");
});
afterEach(() => {
  _resetTrashBinLifecycleForTests();
  vi.useRealTimers();
});

function captureEntry(id: string, fields: Partial<CodexEntry>) {
  captureCodexDeletion({
    projectId: "p",
    tempId: id,
    entry: { ...base, ...fields, id },
    phases: [],
    linkSnapshot,
    categoryLabel: null,
    iconName: null,
  });
}

it.each([{ icon }, { notes }, { aliases: '["Alias"]' }])(
  "設定: 本文・概要が空でも %j は拾える",
  async (fields) => {
    captureEntry("control", { ...fields, summary: "with summary" });
    captureEntry("target", fields);
    await vi.advanceTimersByTimeAsync(2000);
    const items = useTrashBinStore.getState().items;
    expect(items.get("control")?.payload).toMatchObject(fields);
    expect(items.get("target")?.payload).toMatchObject(fields);
  },
);

it.each(["{}", "[]", '{"type":"doc","content":[{"type":"paragraph"}]}', "  "])(
  "設定: 空のノート %s や空の別名配列では退避しない",
  async (empty) => {
    captureEntry("empty", {
      notes: empty,
      aliases: "[ ]",
      icon: " ",
      parentId: " ",
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(useTrashBinStore.getState().items.size).toBe(0);
  },
);

function captureScene(
  id: string,
  content: string,
  synopsis: string | null,
  charCount: number,
) {
  captureSceneDeletion({
    projectId: "p",
    tempId: id,
    linkSnapshot,
    content,
    beats: "[]",
    folderHintName: null,
    node: {
      id,
      projectId: "p",
      title: "A",
      parentId: null,
      nodeType: "scene",
      synopsis,
      status: "outline",
      sortOrder: "a0",
      storyTimeOrder: null,
      storyTimeLabel: null,
      povCharacterId: null,
      locationId: null,
      charCount,
    },
  });
}

it("場面: 本文が空でもあらすじは拾える", async () => {
  captureScene("control", notes, "SYNOPSIS", 4);
  captureScene("target", "{}", "SYNOPSIS", 0);
  await vi.advanceTimersByTimeAsync(2000);
  const items = useTrashBinStore.getState().items;
  const expected = { metadata: { synopsis: "SYNOPSIS" } };
  expect(items.get("control")?.payload).toMatchObject(expected);
  expect(items.get("target")?.payload).toMatchObject(expected);
});

it("場面: 本文全体にルビを付けてもゴミ箱から拾える", async () => {
  const editor = new Editor({
    extensions: [StarterKit, RubyNode],
    content: "<p>星空</p>",
  });
  try {
    for (const id of ["control", "target"]) {
      if (id === "target") {
        editor
          .chain()
          .setTextSelection({ from: 1, to: 3 })
          .setRuby("星空", "ほしぞら")
          .run();
      }
      expect(getDocText(editor.state.doc)).toBe("星空");
      const content = JSON.stringify(editor.getJSON());
      if (id === "target") expect(content).toContain("ほしぞら");
      captureScene(id, content, null, 2);
      await vi.advanceTimersByTimeAsync(2000);
      expect(useTrashBinStore.getState().items.get(id)?.payload).toMatchObject({
        body: content,
      });
    }
  } finally {
    editor.destroy();
  }
});

it("場面: ルビの読みだけで親文字もあらすじも空白なら退避しない", async () => {
  const content = JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "ruby", attrs: { base: " ", annotation: "ほしぞら" } },
        ],
      },
    ],
  });
  captureScene("empty", content, " ", 2);
  await vi.advanceTimersByTimeAsync(2000);
  expect(useTrashBinStore.getState().items.size).toBe(0);
});

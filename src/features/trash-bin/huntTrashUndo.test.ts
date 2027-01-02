// @vitest-environment happy-dom
import type { JSONContent } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexEntry } from "@/features/codex/api";
import type { ForeshadowRow } from "@/features/foreshadow/types";
import { useSettingsStore } from "@/features/settings/settingsStore";
import type { Snippet } from "@/features/snippets/api";
import { pruneTrashItems } from "./api";
import {
  captureCodexDeletion,
  captureForeshadowDeletion,
  captureSceneDeletion,
  captureSnippetDeletion,
} from "./captureHooks";
import { loadTrashForProject, scheduledTrashPrune } from "./retention";
import { installSnippetBodyReader } from "./snippetBodyText";
import {
  _resetTrashBinLifecycleForTests,
  flushPendingTrashItemsStrict,
  useTrashBinStore,
} from "./trashBinStore";
import type { TrashItemData, TrashItemInput } from "./types";

// 再読込は書き込まれた行だけを返す。
const rows = new Map<string, TrashItemData>();
vi.mock("./api", () => ({
  listTrashItems: async () => [...rows.values()],
  createTrashItem: async (
    data: TrashItemInput,
    meta: Pick<TrashItemData, "id" | "charCount" | "isInteresting">,
  ) => {
    const row = { ...data, ...meta, deletedAt: new Date().toISOString() };
    rows.set(row.id, row);
    return row;
  },
  pruneTrashItems: vi.fn(),
}));

const store = useTrashBinStore.getState;
const input = {
  projectId: "p",
  tempId: "trash",
  linkSnapshot: { receiptId: "r", count: 0, unreadable: 0 },
};
const node = {
  id: "s",
  projectId: "p",
  nodeType: "scene",
  parentId: null,
  title: "S",
  sortOrder: "a0",
  synopsis: null,
  status: "draft",
  charCount: 0,
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
};
const scene = {
  ...input,
  node,
  content: "{}",
  beats: "[]",
  folderHintName: null,
};
const synopsisOnly = { ...scene, node: { ...node, synopsis: "構想" } };
const entry = {
  id: "x",
  projectId: "p",
  name: "X",
  type: "character",
  summary: "",
  content: "{}",
  readings: "{}",
  tagsCache: "[]",
  contextMode: "mentioned",
  childrenBudget: "compact",
  version: 0,
} as CodexEntry;
const codex = { ...input, categoryLabel: null, iconName: null, phases: [] };
const snippet = {
  id: "n",
  projectId: "p",
  title: "N",
  content: '{"type":"doc","content":[{"type":"paragraph"}]}',
  sceneId: "s",
  tagsCache: "[]",
} as Snippet;
const foreshadow: ForeshadowRow = {
  id: "f",
  projectId: "p",
  title: "手紙",
  intent: null,
  notes: null,
  payoffSceneId: "s",
  payoffFromPos: 1,
  payoffToPos: 3,
  payoffConfirmed: true,
  abandoned: false,
  secret: false,
  loadBearing: null,
  version: 1,
  codexLinkDirtyAt: null,
  createdAt: new Date(1),
  updatedAt: new Date(2),
};

beforeEach(() => {
  rows.clear();
  store().resetForProject("p");
  useSettingsStore.setState({ projectId: "p", isLoaded: true, cache: {} });
  installSnippetBodyReader();
});
afterEach(_resetTrashBinLifecycleForTests);

async function reloaded() {
  await flushPendingTrashItemsStrict();
  await store().loadItems("p");
  return store().items.get(input.tempId)?.payload;
}

it("紐づけが1件ある場面は保存される", async () => {
  captureSceneDeletion({
    ...scene,
    linkSnapshot: { ...input.linkSnapshot, count: 1 },
  });
  expect(await reloaded()).toMatchObject({ originalId: "s" });
});

it("あらすじだけ書いた場面が再読込後も残る", async () => {
  captureSceneDeletion(synopsisOnly);
  expect(await reloaded()).toMatchObject({ metadata: { synopsis: "構想" } });
});

it.each([
  { parentId: "parent" },
  { aliases: '["別名"]' },
  {
    notes:
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"メモ"}]}]}',
  },
  { notes: "平文のメモ" },
])("本文と概要が空の設定が再読込後も残る：%o", async (fields) => {
  captureCodexDeletion({ ...codex, entry: { ...entry, ...fields } });
  expect(await reloaded()).toMatchObject(fields);
});

function bodyDoc(...content: JSONContent[]) {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content }],
  });
}

const ruby = (base: string) => ({
  type: "ruby",
  attrs: { base, annotation: "ほしぞら" },
});

describe.each([
  {
    name: "設定",
    capture: (content: string) =>
      captureCodexDeletion({
        ...codex,
        entry: {
          ...entry,
          content,
          aliases: "[]",
          parentId: null,
          notes: null,
        },
      }),
  },
  {
    name: "出典のない断片",
    capture: (content: string) =>
      captureSnippetDeletion({
        ...input,
        snippet: {
          ...snippet,
          content,
          sceneId: null,
          sourceChatMessageId: null,
        },
      }),
  },
])("$nameの本文のルビ", ({ capture }) => {
  it("ルビだけでも再読込後に元の本文が1件残る", async () => {
    const body = bodyDoc(ruby("星空"));
    capture(body);
    expect(await reloaded()).toMatchObject({ body });
    expect(store().items.size).toBe(1);
  });

  it("読みがあっても親文字が空白だけなら退避しない", async () => {
    capture(bodyDoc(ruby(" 　")));
    expect(await reloaded()).toBeUndefined();
  });

  it("プレビューには前後の文字と親文字が本文の順に残る", async () => {
    const text = (text: string) => ({ type: "text", text });
    capture(bodyDoc(text("前"), ruby("星空"), text("後")));
    await reloaded();
    expect(store().items.get(input.tempId)?.previewMeta).toMatchObject({
      bodyPreview: "前 星空 後",
    });
  });
});

it("本文を空にした断片の出典場面が再読込後も残る", async () => {
  captureSnippetDeletion({ ...input, snippet });
  expect(await reloaded()).toMatchObject({ sceneId: "s" });
});

it.each(["意図", null])(
  "伏線の回収先と位置が再読込後も残る、意図=%s",
  async (intent) => {
    captureForeshadowDeletion({
      ...input,
      foreshadow: { ...foreshadow, intent },
    });
    expect(await reloaded()).toMatchObject({
      payoffSceneRef: "s",
      payoffFromPos: 1,
      payoffToPos: 3,
    });
  },
);

it.each([
  { payoffSceneId: "s", payoffFromPos: null, payoffToPos: null },
  { payoffSceneId: null, payoffFromPos: 0, payoffToPos: 3 },
])("伏線の回収先か範囲の片方だけでも残る：%o", async (payoff) => {
  captureForeshadowDeletion({
    ...input,
    foreshadow: { ...foreshadow, ...payoff },
  });
  expect(await reloaded()).toMatchObject({
    payoffSceneRef: payoff.payoffSceneId,
    payoffFromPos: payoff.payoffFromPos,
    payoffToPos: payoff.payoffToPos,
  });
});

it("回収先も位置もなく名前だけの伏線は退避しない", async () => {
  captureForeshadowDeletion({
    ...input,
    foreshadow: {
      ...foreshadow,
      payoffSceneId: null,
      payoffFromPos: null,
      payoffToPos: null,
      payoffConfirmed: false,
    },
  });
  expect(await reloaded()).toBeUndefined();
});

it("ゴミ箱を無効にした作品では内容や参照だけの削除を保留せず、書き込まない", async () => {
  useSettingsStore.setState({ cache: { "trashBin.enabled": "false" } });
  captureSceneDeletion(synopsisOnly);
  captureCodexDeletion({ ...codex, entry: { ...entry, parentId: "parent" } });
  captureSnippetDeletion({ ...input, snippet });
  captureForeshadowDeletion({ ...input, foreshadow });
  expect(store().pendingQueue).toEqual([]);
  await flushPendingTrashItemsStrict();
  expect(rows.size).toBe(0);
});

it("あらすじだけの場面も作品の保持期限で掃除されたら一覧から消える", async () => {
  useSettingsStore.setState({ cache: { "trashBin.retentionDays": "30" } });
  captureSceneDeletion(synopsisOnly);
  expect(await reloaded()).toBeDefined();
  vi.mocked(pruneTrashItems).mockImplementationOnce(async () =>
    Number(rows.delete(input.tempId)),
  );
  await loadTrashForProject("p");
  await scheduledTrashPrune();
  expect(pruneTrashItems).toHaveBeenCalledExactlyOnceWith("p", 30, 10_500);
  expect(store().items.has(input.tempId)).toBe(false);
});

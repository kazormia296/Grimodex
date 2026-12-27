// @vitest-environment happy-dom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Node } from "@xyflow/react";

// 地図の AI Branch が AI へ送る断片の本文（種と pin の 2 経路）。JSON の doc は今までどおり
// 段落ごとの改行、平文・HTML は chat の文脈と同じ読み手で文字にする（HTML はタグを送らない）。

const h = vi.hoisted(() => ({
  snippets: [] as Array<Record<string, unknown>>,
  pins: [] as Array<Record<string, unknown>>,
  visible: vi.fn(),
  closed: vi.fn(async () => new Set<string>()),
}));

vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: {
    getState: () => ({
      entries: [
        { id: "v", name: "今の名" },
        { id: "h", name: "秘名" },
      ],
    }),
  },
}));
vi.mock("@/features/codex/context/codexHiddenFromAi", () => ({
  visibleCodexForAi: h.visible,
}));
vi.mock("@/features/codex/context/codexHiddenAnyPhase", () => ({
  listCodexIdsClosedForAiWithoutScene: h.closed,
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: { getState: () => ({ nodes: [] }) },
}));
vi.mock("@/features/snippets/snippetStore", () => ({
  useSnippetStore: { getState: () => ({ entries: h.snippets }) },
}));
vi.mock("@/features/chat/chatStore", () => ({
  useChatStore: { getState: () => ({ activeSessionId: "s1" }) },
}));
vi.mock("@/features/chat/chatApi", () => ({
  listPinnedCodexEntries: async () => [],
  listPinnedSnippetEntries: async () => h.pins,
  listPinnedStickyEntries: async () => [],
}));
vi.mock("@/features/project/contextAtoms", () => ({
  fetchProjectContext: async () => null,
}));
vi.mock("@/features/settings/settingsStore", () => ({
  useSettingsStore: { getState: () => ({ get: () => "" }) },
}));

import { installSnippetBodyReader } from "@/features/trash-bin/snippetBodyText";
import {
  collectAiBranchSeeds,
  fetchActiveSessionSpotlight,
  prepareAiBranchSendContext,
} from "./aiBranchContext";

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
  // JSON は今までと同じ（段落ごとの改行。chat の「空白 1 つ」にはしない）。
  { name: "JSON", raw: JSON_BODY, body: "第一段落\n第二段落" },
  { name: "平文", raw: PLAIN_BODY, body: "一行目\n二行目\n三行目" },
  { name: "HTML", raw: HTML_BODY, body: "一行目\n二行目" },
] as const;

// 空の本文は body なし（題名だけの種になる）。
const EMPTY_BODIES: Array<string | null | undefined> = [
  null,
  undefined,
  "",
  "{}",
  "   ",
];
// 空ではないが doc でも HTML でもない本文。例外を投げず、文字のまま読む。
const ODD_BODIES = ["null", "123", '"abc"', '{"a":1}'] as const;

async function seedBody(raw: string | null | undefined) {
  h.snippets = [{ id: "sn1", title: "断片", content: raw }];
  const [seed] = collectAiBranchSeeds(
    [{ id: "snippet:sn1" }] as Node[],
    [],
    [],
  );
  return seed;
}

async function pinBody(raw: string | null | undefined) {
  h.pins = [{ id: "sn1", title: "断片", content: raw }];
  const [pin] = await fetchActiveSessionSpotlight();
  return pin;
}

const PATHS = [
  { name: "種（collectAiBranchSeeds）", read: seedBody },
  { name: "pin（fetchActiveSessionSpotlight）", read: pinBody },
] as const;

describe("AI Branch の断片の本文", () => {
  beforeAll(() => {
    // 試験環境は未登録で、未登録の fallback は非 JSON の本文を生のまま返す。
    installSnippetBodyReader();
  });
  beforeEach(() => {
    h.snippets = [];
    h.pins = [];
  });

  for (const path of PATHS) {
    describe(path.name, () => {
      it.each(FORMS)(
        "$name の本文が入る（HTML はタグを送らない）",
        async (form) => {
          const seed = await path.read(form.raw);
          expect(seed).toEqual({
            type: "snippet",
            title: "断片",
            body: form.body,
            ...(form.name === "JSON" ? {} : { snippetRaw: form.raw }),
          });
          expect(seed?.body).not.toContain("<p>");
        },
      );

      it("収集時は名前なし、送信時だけ可視の今の名、判定例外は名前なし", async () => {
        const raw =
          "<p>@手書き" +
          ["v", "h", "missing"]
            .map(
              (id) =>
                `<span data-type="mention" data-id="${id}" data-label="旧名">@旧名</span>`,
            )
            .join("") +
          "</p>";
        const seed = await path.read(raw);
        expect(seed?.body).toBe("@手書き");
        const prepare = async () => {
          const { seeds, spotlight } = await prepareAiBranchSendContext({
            projectId: "p",
            seeds: h.pins.length ? [] : [seed!],
          });
          return [...seeds, ...spotlight];
        };
        h.visible.mockResolvedValueOnce({ ids: ["v", "missing"] });
        expect(await prepare()).toEqual([
          { type: "snippet", title: "断片", body: "@手書き@今の名" },
        ]);
        expect(h.visible).toHaveBeenCalledWith(["v", "h", "missing"], {
          projectId: "p",
          sceneId: null,
        });
        h.closed.mockResolvedValueOnce(new Set(["v"]));
        h.visible.mockResolvedValueOnce({ ids: ["v"] });
        expect(await prepare()).toEqual([
          { type: "snippet", title: "断片", body: "@手書き" },
        ]);
        h.visible.mockRejectedValueOnce(new Error("DB"));
        expect(await prepare()).toEqual([
          { type: "snippet", title: "断片", body: "@手書き" },
        ]);
      });

      it.each(EMPTY_BODIES)(
        "空の本文 %j は例外を投げず、body なし",
        async (raw) => {
          const seed = await path.read(raw);
          expect(seed?.title).toBe("断片");
          expect(seed?.body).toBeUndefined();
        },
      );

      it.each(ODD_BODIES)(
        "変な本文 %j でも例外を投げず、文字のまま読む",
        async (raw) => {
          const seed = await path.read(raw);
          expect(seed?.body).toBe(raw);
        },
      );
    });
  }
});

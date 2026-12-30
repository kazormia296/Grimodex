import { describe, expect, it, vi } from "vitest";
import { normalizeForeshadowRow } from "@/../electron/shared/readDomain/features/foreshadow/normalizeForeshadowRow";
import { readForeshadowReviewFields } from "@/../electron/shared/readDomain/features/foreshadow/readRows";
import {
  selectD4CodexEntries,
  type D4CodexEntryRow,
  type D4CodexScene,
} from "../d4CodexSelection";
import { D4_SEND_LIMITS } from "../d4SendLimits";
import type { D4SendPort } from "./d4SendContract";
import { runForeshadowReviewExtractionCore } from "./foreshadowReviewExtractionCore";
import { runPlotReviewExtractionCore } from "./plotReviewExtractionCore";

vi.mock("./narrativeAiTaskGuard", () => ({
  blockNarrativeAiTask: () => false,
}));

function entry(
  id: string,
  alias: string,
  contextMode = "mentioned",
): D4CodexEntryRow {
  return {
    id,
    contextMode,
    name: `${id}の名`,
    summary: `${id}の概要`,
    content: `${id}の本文`,
    aliases: [alias],
    excludedAliases: [],
    details: [],
  };
}

function phase(
  entryId: string,
  anchorNodeId: string,
  contextModeOverride: string,
) {
  return {
    id: `${entryId}-${anchorNodeId}`,
    entryId,
    anchorNodeId,
    contextModeOverride,
    summaryOverride: null,
    contentOverride: null,
    label: "変化",
    version: 0,
    createdAt: "",
    updatedAt: "",
  };
}

function detail(
  label: string,
  baseValue: string,
  fieldType = "text",
  includeInContext = true,
) {
  return { definitionId: label, label, baseValue, fieldType, includeInContext };
}

async function prepare(unresolved = false) {
  const first: D4CodexScene = {
    sceneId: "scene-first",
    title: "始まり",
    nodeType: "scene",
    contextMode: null,
    orderIndex: 3,
    bodyText: "あかりと月、森と海と星。",
  };
  const last = {
    ...first,
    sceneId: "scene-last",
    title: "結末",
    orderIndex: 8,
    bodyText: "場面の文",
  };
  const selection = await selectD4CodexEntries({
    scenes: [
      last,
      { ...first, nodeType: "note", bodyText: "ノート専用" },
      first,
    ],
    entries: [
      entry("基点", "あかり", "hidden"),
      entry("途中闇", "月"),
      entry("未知指定", "森", "future"),
      entry("未知の変化", "海"),
      {
        ...entry("公開", "星"),
        name: "公開の名別名.*",
        summary: "公開の概要別名.*",
        content: "別名.*公開の本文別名.*",
        excludedAliases: ["別名.*", ""],
        details: [
          detail("色別名.*", "赤別名.*"),
          detail("形", "丸", "dropdown"),
          detail("参照欄", "参照値", "codex_reference"),
          detail("以前の参照", '["基点"]'),
          detail("対象外", "非対象値", "text", false),
          detail("未対応", "未知の値", "future"),
        ],
      },
    ],
    phases: [
      phase("基点", first.sceneId, "always"),
      phase("途中闇", first.sceneId, "hidden"),
      phase("途中闇", last.sceneId, "mentioned"),
      phase("未知指定", first.sceneId, "mentioned"),
      phase("未知の変化", last.sceneId, "future"),
    ],
    phaseDetailOverrides: [],
    phaseResolutionMode: "reading",
    sceneTimeIndex: {
      readingOrder: new Map([
        [first.sceneId, 0],
        [unresolved ? "other" : last.sceneId, 1],
      ]),
      explicitStoryOrder: new Map(),
      inheritedStoryOrder: new Map(),
      liveSceneCount: 2,
      scheduledSceneCount: 0,
      revision: 1,
    },
    matchText: async (text, entries) =>
      entries.flatMap(({ id, aliases }) => {
        const from = text.indexOf(aliases[0]);
        return from < 0
          ? []
          : [{ entryId: id, from, to: from + aliases[0].length }];
      }),
    budget: D4_SEND_LIMITS,
    plainText: (text) => text,
    detailPlainText: (text) => text,
  });
  const input = {
    language: "ja" as const,
    scenes: selection.scenes,
    codexEntries: selection.codexEntries,
    customInstruction: "今回だけの指示",
    planDigest: selection.digest,
    counts: {
      droppedEntries: selection.counts.gateExcluded,
      detailsExcluded: selection.counts.detailsExcluded,
    },
    unreadableMark: "[読取不能]",
    capsMaxOutputTokens: null,
  };
  const deps = {
    send: vi.fn<D4SendPort>(async () => ({ ok: false, kind: "refused" })),
    workspace: {
      capture: () => ({ path: "test", openRevision: 1 }),
      isCurrent: () => true,
    },
    recheck: async () => selection.digest,
  };
  return { input, deps };
}

const row = normalizeForeshadowRow({
  id: "f1",
  title: "伏線の題",
  intent: "一つ目の意図",
  notes: "伏線メモ",
  payoff_scene_id: "scene-last",
  payoff_from_pos: 0,
  payoff_to_pos: 17,
  payoff_confirmed: 1,
});
const existing = { ...readForeshadowReviewFields(row), excludedFromAi: false };

describe.each(["伏線", "プロット"])("%s の見直しの送信内容", (kind) => {
  async function send(unresolved = false) {
    const { input, deps } = await prepare(unresolved);
    if (kind === "伏線") {
      await runForeshadowReviewExtractionCore(
        { ...input, existingForeshadows: [existing] },
        deps,
      );
    } else {
      await runPlotReviewExtractionCore(
        { ...input, existingThreadNames: ["プロットの題"] },
        deps,
      );
    }
    expect(deps.send).toHaveBeenCalledOnce();
    return deps.send.mock.calls[0][0].instruction;
  }

  it("base・一場面でも非公開・不明な設定を項目ごと外し、除外別名と参照値を送らない", async () => {
    const instruction = await send();
    expect(instruction).not.toMatch(
      /基点|途中闇|未知指定|未知の変化|別名\.\*|mentioned|always/,
    );
    expect(instruction).not.toMatch(
      /参照欄|参照値|以前の参照|対象外|非対象値|未対応|未知の値/,
    );
    expect(instruction).not.toMatch(/ノート専用|伏線メモ|scene-last/);
    if (kind === "伏線") {
      expect(instruction).toContain("\n  意図: 一つ目の意図");
    } else {
      expect(instruction).not.toContain("一つ目の意図");
    }
    for (const text of [
      "公開の名",
      "公開の概要",
      "公開の本文",
      "色: 赤",
      "形: 丸",
      "今回だけの指示",
      "[S0002] 結末（順序 8）",
      "場面の文",
      `${kind}の題`,
    ]) {
      expect(instruction).toContain(text);
    }
  });

  it("場面が一つでも解決できないときは設定を一つも送らない", async () => {
    const instruction = await send(true);
    expect(instruction).not.toMatch(
      /基点|途中闇|未知指定|未知の変化|公開の|色: 赤/,
    );
    expect(instruction).toContain("場面の文");
  });
});

it("伏線の回収予定は送る場面の sourceRef・範囲・確定状態だけを渡す", async () => {
  const { input, deps } = await prepare();
  await runForeshadowReviewExtractionCore(
    {
      ...input,
      existingForeshadows: [
        existing,
        {
          ...existing,
          id: "f2",
          intent: "二つ目の意図",
          payoffSceneId: "outside",
          payoffToPos: 98765,
        },
      ],
    },
    deps,
  );
  const instruction = deps.send.mock.calls[0][0].instruction;
  expect(instruction).toContain("回収予定: S0002（0 から 17、確定）");
  expect(instruction).toContain("\n  意図: 二つ目の意図");
  expect(instruction).not.toMatch(/scene-last|outside|98765|伏線メモ/);
});

it.each([true, undefined, null])(
  "excludedFromAi=%s の伏線だけを既存一覧を含む指示文全体から外す",
  async (excludedFromAi) => {
    const { input, deps } = await prepare();
    const hidden = {
      ...existing,
      id: "excluded-id",
      title: "非公開の題",
      intent: "非公開の意図",
      notes: "非公開のメモ",
      setups: [{ sceneId: "非公開の仕掛け" }],
      payoffFromPos: 87654,
      excludedFromAi,
    };
    await runForeshadowReviewExtractionCore(
      { ...input, existingForeshadows: [hidden, existing] },
      deps,
    );
    expect(deps.send).toHaveBeenCalledOnce();
    const { instruction } = deps.send.mock.calls[0][0];
    expect(instruction).toContain("伏線の題");
    expect(instruction).toContain("一つ目の意図");
    expect(instruction).not.toMatch(/非公開の|excluded-id|87654/);
  },
);

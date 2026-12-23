import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { useCodexStore } from "@/features/codex/codexStore";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { beginPhaseExclusion } from "@/features/codex/phaseExclusion";
import { beginEntryExclusion } from "@/features/codex/entryExclusion";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import type { TreeNodeData } from "@/features/tree/types";
import {
  documentKeyFromBinding,
  type DocumentKey,
} from "../document/documentKey";
import {
  addInlineAiBodySources,
  copyInlineAiSourcesToPrompt,
  inheritInlineAiBodySources,
  readInlineAiBodySources,
} from "./inlineAiBodySources";
import {
  assertInlineAiBodySourcesCanSend,
  bindInlineAiPrompt,
  captureInlineAiBodySources,
  isInlineAiBodySourceBlocked,
  UNTRACKED_PEER_BODY_SOURCE,
  assertInlineAiPhaseBodyCanSend,
  InlineAiPhaseBodyBlockedError,
  isInlineAiPhaseBodyBlocked,
  readLoadedPhaseBodySource,
  recordLoadedPhaseBodySource,
} from "./inlineAiPhaseBody";

const documentKey = { kind: "codex", id: "entry", phaseId: "P" } as const;
const baseKey = { ...documentKey, phaseId: null };
const matchTarget = {
  id: documentKey.id,
  name: "項目",
  type: "character",
  aliases: null,
  excludedAliases: null,
};
const timestamp = "2026-01-01T00:00:00.000Z";
const inheritedHiddenToast = "inlineAi.phaseBodyInheritedHidden";
const entryHiddenToast = "inlineAi.entryBodyHidden";
const entryUnavailableToast = "inlineAi.entryVisibilityUnavailable";

function setBaseMode(contextMode: string) {
  const target = { ...matchTarget, contextMode };
  useCodexStore.setState({ completionTargets: [target] });
}

function scene(id: string, sortOrder: string): TreeNodeData {
  return {
    id,
    projectId: "project",
    parentId: null,
    nodeType: "scene",
    title: id,
    synopsis: null,
    intent: null,
    sortOrder,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function phase(
  id: string,
  anchorNodeId: string,
  contextModeOverride: string | null = "mentioned",
  contentOverride: string | null = null,
): CodexEntryPhase {
  return {
    id,
    entryId: documentKey.id,
    anchorNodeId,
    label: id,
    summaryOverride: null,
    contentOverride,
    contextModeOverride,
    version: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

const publicPhase = phase("P", "scene-3");
const hiddenPhase = phase("H", "scene-1", "hidden", "非公開の本文");

function setPhases(...phases: CodexEntryPhase[]) {
  usePhaseStore.setState({
    phasesByEntry: { [documentKey.id]: phases },
    sceneTimeIndex: buildSceneTimeIndex([
      scene("scene-1", "a0"),
      scene("scene-2", "a1"),
      scene("scene-3", "a2"),
      scene("scene-4", "a3"),
    ]),
    resolutionMode: "reading",
  });
}

function expectBlocked(toastKey: string, key: DocumentKey = documentKey) {
  const notify = vi.spyOn(toast, "info").mockReturnValue(1);
  expect(() => assertInlineAiPhaseBodyCanSend(key)).toThrow(
    InlineAiPhaseBodyBlockedError,
  );
  expect(isInlineAiPhaseBodyBlocked(key)).toBe(true);
  expect(notify).toHaveBeenCalledWith(expect.any(String), { id: toastKey });
}

function expectAllowed(key: DocumentKey = documentKey) {
  const notify = vi.spyOn(toast, "info").mockReturnValue(1);
  expect(() => assertInlineAiPhaseBodyCanSend(key)).not.toThrow();
  expect(isInlineAiPhaseBodyBlocked(key)).toBe(false);
  expect(notify).not.toHaveBeenCalled();
}

afterEach(() => {
  useCodexStore.setState({ completionTargets: [] });
  usePhaseStore.setState(usePhaseStore.getInitialState());
  vi.restoreAllMocks();
});

describe("インライン AI への項目本文の送信判定", () => {
  it.each(["本体", "Phase"])("保存中の項目の%sは送れない", (view) => {
    const key = view === "本体" ? baseKey : documentKey;
    const other = { ...baseKey, id: "other" };
    setPhases({ ...publicPhase, contentOverride: "本文" });
    useCodexStore.setState({
      completionTargets: [documentKey.id, other.id].map((id) => ({
        ...matchTarget,
        id,
        contextMode: "always",
      })),
    });
    const finish = beginEntryExclusion(documentKey.id);
    try {
      expectAllowed(other);
      expectBlocked(entryUnavailableToast, key);
      setBaseMode("hidden");
      expectBlocked(entryHiddenToast, key);
    } finally {
      finish();
    }
  });

  it.each(["hidden", "weird"])(
    "基本設定が %s の項目は base の本文を送れない",
    (mode) => {
      setBaseMode(mode);
      expectBlocked(entryHiddenToast, baseKey);
    },
  );

  it.each(["always", "mentioned", "suppress"])(
    "基本設定が %s の項目は base の本文を送れる",
    (mode) => {
      setBaseMode(mode);
      expectAllowed(baseKey);
    },
  );

  it("ストアに項目がなければ base の本文を送れない", () => {
    expectBlocked(entryUnavailableToast, baseKey);
  });

  it("基本設定の露出モードが未設定なら base の本文を送れない", () => {
    useCodexStore.setState({ completionTargets: [matchTarget] });
    expectBlocked(entryUnavailableToast, baseKey);
  });

  it("基本設定が hidden なら公開 Phase 自身の本文も送れない", () => {
    setBaseMode("hidden");
    setPhases({ ...publicPhase, contentOverride: "自身の本文" });
    expectBlocked(entryHiddenToast);
  });

  it("基本設定が hidden なら Phase が継承した本文も送れない", () => {
    setBaseMode("hidden");
    setPhases({ ...publicPhase, contextModeOverride: null });
    expectBlocked(entryHiddenToast);
  });

  it("基本設定と Phase がともに hidden なら基本設定の通知を出す", () => {
    setBaseMode("hidden");
    setPhases({ ...publicPhase, contextModeOverride: "hidden" });
    expectBlocked(entryHiddenToast);
  });

  it.each([
    ["場面", { kind: "tree", id: "scene-1", storage: "database" }],
    ["スニペット", { kind: "snippet", id: "snippet-1" }],
    ["年表イベント", { kind: "chronicle-event", id: "event-1" }],
  ] as const)("ストアに項目がなくても%sの本文を送れる", (_label, key) => {
    expectAllowed(key);
  });
});

describe("インライン AI への Phase 本文の送信判定", () => {
  beforeEach(() => {
    setBaseMode("always");
  });

  it("読み込んだ本文の出所を未記録、項目のベース、Phase の ID に区別する", () => {
    const key = documentKeyFromBinding(documentKey);

    expect(readLoadedPhaseBodySource(key)).toBeUndefined();
    expect(readLoadedPhaseBodySource(null)).toBeUndefined();
    expect(readLoadedPhaseBodySource(undefined)).toBeUndefined();
    recordLoadedPhaseBodySource(key, null);
    expect(readLoadedPhaseBodySource(key)).toBeNull();
    recordLoadedPhaseBodySource(key, hiddenPhase.id);
    recordLoadedPhaseBodySource(key, undefined);
    expect(readLoadedPhaseBodySource(key)).toBe(hiddenPhase.id);
    expect(
      readLoadedPhaseBodySource(documentKeyFromBinding(documentKey)),
    ).toBeUndefined();
  });

  it("基本設定も Phase も公開なら Phase の本文を送れる", () => {
    setPhases({ ...publicPhase, contentOverride: "自身の本文" });
    expectAllowed();
  });

  it.each([
    ["hidden", "hidden"],
    ["不明な値", "unknown"],
  ])("%s の先行 Phase から継承した本文は送れない", (_label, mode) => {
    setPhases(publicPhase, { ...hiddenPhase, contextModeOverride: mode });
    expectBlocked(inheritedHiddenToast);
  });

  it("直近の本文の出所が公開 Phase なら送れる", () => {
    setPhases(
      publicPhase,
      hiddenPhase,
      phase("S2", "scene-2", "always", "公開の本文"),
    );
    expectAllowed();
  });

  it("公開 Phase 自身が本文を持つときは先行 Phase が hidden でも送れる", () => {
    setPhases(hiddenPhase, { ...publicPhase, contentOverride: "自身の本文" });
    expectAllowed();
  });

  it("本文の出所が項目のベースなら送れる", () => {
    setPhases(
      { ...hiddenPhase, contentOverride: null },
      publicPhase,
      phase("後続", "scene-4", "hidden", "後続 Phase の本文"),
    );
    expectAllowed();
  });

  it.each([
    ["hidden", "hidden"],
    ["不明な値", "unknown"],
  ])(
    "起点を解決できないときは、編集画面と同じく項目のベース本文を出すので、%s の別 Phase に本文があっても送れる",
    (_label, mode) => {
      setPhases(
        { ...publicPhase, anchorNodeId: "missing" },
        { ...hiddenPhase, contextModeOverride: mode },
      );
      expectAllowed();
    },
  );

  it("起点を解決できなくても、公開 Phase 自身が本文を持てば送れる", () => {
    setPhases(hiddenPhase, {
      ...publicPhase,
      anchorNodeId: "missing",
      contentOverride: "自身の本文",
    });
    expectAllowed();
  });

  it.each([
    ["hidden", "hidden", "inlineAi.phaseBodyHidden"],
    ["不明な値", "unknown", "inlineAi.phaseVisibilityUnavailable"],
  ])("編集中の Phase 自身が %s なら送れない", (_label, mode, key) => {
    setPhases({ ...publicPhase, contextModeOverride: mode });
    expectBlocked(key);
  });

  it("編集中の Phase がストアになければ送れない", () => {
    setPhases(hiddenPhase);
    expectBlocked("inlineAi.phaseVisibilityUnavailable");
  });

  it.each([
    {
      change: "H の本文が消されても",
      phases: [{ ...hiddenPhase, contentOverride: null }],
    },
    { change: "H が削除されても", phases: [] },
    {
      change: "H の起点が編集中の Phase より後ろへ移っても",
      phases: [{ ...hiddenPhase, anchorNodeId: "scene-4" }],
    },
    {
      change: "H と編集中の Phase の間に本文を持つ公開 Phase が追加されても",
      phases: [hiddenPhase, phase("S", "scene-2", "always", "公開の本文")],
    },
  ])("$change、読み込み元の hidden Phase の本文は送れない", ({ phases }) => {
    const key = documentKeyFromBinding(documentKey);
    setPhases(hiddenPhase, publicPhase);
    recordLoadedPhaseBodySource(key, hiddenPhase.id);

    setPhases(...phases, publicPhase);
    expectBlocked(inheritedHiddenToast, key);
  });

  it.each(["hidden", "unknown"])(
    "読み込み元の Phase が公開の間は送れ、後から %s になると送れない",
    (mode) => {
      const key = documentKeyFromBinding(documentKey);
      const source = phase("S", "scene-1", "always", "読み込んだ公開の本文");
      setPhases(source, publicPhase);
      recordLoadedPhaseBodySource(key, source.id);
      expectAllowed(key);

      setPhases(
        { ...source, contextModeOverride: mode },
        phase("S2", "scene-2", "always", "後から追加された公開の本文"),
        publicPhase,
      );
      expectBlocked(inheritedHiddenToast, key);
    },
  );

  it("読み込み元が hidden でも編集中の公開 Phase に本文を保存した後は送れる", () => {
    const key = documentKeyFromBinding(documentKey);
    setPhases(hiddenPhase, publicPhase);
    recordLoadedPhaseBodySource(key, hiddenPhase.id);

    setPhases(hiddenPhase, { ...publicPhase, contentOverride: "" });
    expectAllowed(key);
  });

  it("同じ文書から作り直した未記録のキーは再計算した出所だけで判定する", () => {
    const key = documentKeyFromBinding(documentKey);
    setPhases(hiddenPhase, publicPhase);
    recordLoadedPhaseBodySource(key, hiddenPhase.id);
    const unrecordedKey = documentKeyFromBinding(documentKey);

    setPhases({ ...hiddenPhase, contentOverride: null }, publicPhase);
    expectAllowed(unrecordedKey);

    setPhases(hiddenPhase, publicPhase);
    expectBlocked(inheritedHiddenToast, unrecordedKey);
  });

  it("読み込み元が項目のベースなら再計算した出所が公開のときは送れる", () => {
    const key = documentKeyFromBinding(documentKey);
    setPhases(publicPhase);
    recordLoadedPhaseBodySource(key, null);

    setPhases(
      hiddenPhase,
      phase("S", "scene-2", "always", "公開の本文"),
      publicPhase,
    );
    expectAllowed(key);

    setPhases(hiddenPhase, publicPhase);
    expectBlocked(inheritedHiddenToast, key);
  });
});

describe("参照元を控える条件", () => {
  const source = phase("S", "scene-1", "always", "先行");
  const loaded = phase("Q", "scene-4", "always", "読込");
  const s = { entryId: "entry", phaseId: "S" };
  const q = { entryId: "entry", phaseId: "Q" };

  it.each([
    ["解決した参照元だけ", undefined, [source], [s]],
    ["読み込んだ参照元だけ", "Q", [loaded], [q]],
    ["別々の Phase", "Q", [source, loaded], [s, q]],
    ["同じ Phase", "S", [source], [s]],
    ["項目の本体を読み、先行 Phase を解決", null, [source], [s]],
  ] as const)("%s", (_, id, phases, expected) => {
    const key = { ...documentKey };
    recordLoadedPhaseBodySource(key, id);
    setPhases(...phases, publicPhase);
    expect(captureInlineAiBodySources(key)).toEqual(expected);
  });

  it.each(["", "本文"])(
    "自身の本文がある場合は控えない（%s）",
    (contentOverride) => {
      const key = { ...documentKey };
      recordLoadedPhaseBodySource(key, "S");
      setPhases(source, { ...publicPhase, contentOverride });
      expect(captureInlineAiBodySources(key)).toEqual([]);
    },
  );

  it("項目の本体と場面では控えない", () => {
    setPhases(source, publicPhase);
    expect(captureInlineAiBodySources(baseKey)).toEqual([]);
    expect(
      captureInlineAiBodySources({
        kind: "tree",
        id: "scene-1",
        storage: "database",
      }),
    ).toEqual([]);
  });

  it("分割の参照元が不明なら、保存後もその要求を止める", () => {
    const key = { ...documentKey };
    recordLoadedPhaseBodySource(key, UNTRACKED_PEER_BODY_SOURCE);
    setPhases(publicPhase);
    const [first] = bindInlineAiPrompt([{}], key);
    expect(readInlineAiBodySources(first)).toEqual([
      { entryId: "entry", phaseId: UNTRACKED_PEER_BODY_SOURCE },
    ]);
    setPhases({ ...publicPhase, contentOverride: "本文" });
    expect(isInlineAiBodySourceBlocked(first)).toBe(true);
  });

  it.each(["非表示", "不明な値", "削除"])(
    "控えた参照元が%sなら、自分の本文があっても止める",
    (mode) => {
      const notify = vi.spyOn(toast, "info").mockReturnValue(1);
      setPhases(source, publicPhase);
      const [first] = bindInlineAiPrompt([{}], documentKey);
      expect(isInlineAiBodySourceBlocked(first)).toBe(false);
      setPhases(
        { ...publicPhase, contentOverride: "本文" },
        ...(mode === "削除"
          ? []
          : [
              {
                ...source,
                contextModeOverride: mode === "非表示" ? "hidden" : "unknown",
              },
            ]),
      );
      expect(() => assertInlineAiBodySourcesCanSend(first)).toThrow(
        InlineAiPhaseBodyBlockedError,
      );
      expect(notify).toHaveBeenCalledWith(expect.any(String), {
        id: inheritedHiddenToast,
      });
    },
  );

  it("控えは減らず、記録済みの要求は束縛の時に控え直さない", () => {
    setPhases(source, publicPhase);
    const context = {};
    const first = {};
    copyInlineAiSourcesToPrompt(context, first);
    expect(readInlineAiBodySources(first)).toBeUndefined();
    addInlineAiBodySources(context, []);
    copyInlineAiSourcesToPrompt(context, first);
    bindInlineAiPrompt([first], documentKey);
    expect(readInlineAiBodySources(first)).toEqual([]);
    addInlineAiBodySources(context, [q]);
    bindInlineAiPrompt([context], documentKey);
    expect(readInlineAiBodySources(context)).toEqual([q]);
    const rebuilt = {};
    addInlineAiBodySources(rebuilt, [s]);
    inheritInlineAiBodySources(context, rebuilt);
    addInlineAiBodySources(rebuilt, [q]);
    addInlineAiBodySources(rebuilt, []);
    expect(readInlineAiBodySources(rebuilt)).toEqual([s, q]);
    expect(readInlineAiBodySources(first)).toEqual([]);
  });
});

it.each([
  ["自身", "P", "inlineAi.phaseVisibilityUnavailable"],
  ["解決した継承元", "S", inheritedHiddenToast],
  ["読み込んだ出所", "Q", inheritedHiddenToast],
])("保存中の Phase の%sは送れない", (_, id, reason) => {
  const key = { ...documentKey };
  setBaseMode("always");
  setPhases(
    phase("S", "scene-1", "always", "先行"),
    phase("Q", "scene-4", "always", "読込"),
    id === "P" ? { ...publicPhase, contentOverride: "自身" } : publicPhase,
  );
  recordLoadedPhaseBodySource(key, "Q");
  const finish = beginPhaseExclusion(id);
  try {
    expectBlocked(reason, key);
  } finally {
    finish();
  }
});

it("自身の本文を保存した後に始めた別の要求は、継承元の保存中でも送れる", () => {
  const key = { ...documentKey };
  const source = phase("S", "scene-1", "always", "先行");
  setBaseMode("always");
  recordLoadedPhaseBodySource(key, source.id);
  setPhases(source, publicPhase);
  const [first] = bindInlineAiPrompt([{}], key);
  setPhases(source, { ...publicPhase, contentOverride: "自身" });
  const finish = beginPhaseExclusion(source.id);
  try {
    const [next] = bindInlineAiPrompt([{}], key);
    expectAllowed(key);
    expect(isInlineAiBodySourceBlocked(next)).toBe(false);
    expect(isInlineAiBodySourceBlocked(first)).toBe(true);
  } finally {
    finish();
  }
});

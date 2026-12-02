import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import type { TreeNodeData } from "@/features/tree/types";
import {
  assertInlineAiPhaseBodyCanSend,
  InlineAiPhaseBodyBlockedError,
  isInlineAiPhaseBodyBlocked,
} from "./inlineAiPhaseBody";

const documentKey = { kind: "codex", id: "entry", phaseId: "P" } as const;
const timestamp = "2026-01-01T00:00:00.000Z";
const inheritedHiddenToast = "inlineAi.phaseBodyInheritedHidden";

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

function expectBlocked(toastKey: string) {
  const notify = vi.spyOn(toast, "info").mockReturnValue(1);
  expect(() => assertInlineAiPhaseBodyCanSend(documentKey)).toThrow(
    InlineAiPhaseBodyBlockedError,
  );
  expect(isInlineAiPhaseBodyBlocked(documentKey)).toBe(true);
  expect(notify).toHaveBeenCalledWith(expect.any(String), { id: toastKey });
}

function expectAllowed() {
  const notify = vi.spyOn(toast, "info").mockReturnValue(1);
  expect(() => assertInlineAiPhaseBodyCanSend(documentKey)).not.toThrow();
  expect(isInlineAiPhaseBodyBlocked(documentKey)).toBe(false);
  expect(notify).not.toHaveBeenCalled();
}

afterEach(() => {
  usePhaseStore.setState(usePhaseStore.getInitialState());
  vi.restoreAllMocks();
});

describe("インライン AI への Phase 本文の送信判定", () => {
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
    "起点を解決できず、%s の別 Phase に本文があれば送れない",
    (_label, mode) => {
      setPhases(
        { ...publicPhase, anchorNodeId: "missing" },
        { ...hiddenPhase, contextModeOverride: mode },
      );
      expectBlocked(inheritedHiddenToast);
    },
  );

  it("起点を解決できなくても、非公開の本文の候補がなければ送れる", () => {
    setPhases(
      { ...publicPhase, anchorNodeId: "missing" },
      { ...hiddenPhase, contentOverride: null },
      phase("S2", "scene-2", "always", "公開の本文"),
    );
    expectAllowed();
  });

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
});

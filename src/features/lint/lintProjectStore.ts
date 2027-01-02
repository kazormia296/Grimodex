/**
 * Project-scan state (Phase 2 Project mode).
 *
 * Kept separate from `lintStore` so the live-editor pipeline and the
 * all-scenes pipeline can coexist: flipping between Current and Project
 * modes in the panel should not throw away either side's results.
 */

import { create } from "zustand";
import {
  getLoadedProjectId,
  getProjectRevision,
  subscribeCurrentProjectChange,
} from "@/application/project/currentProjectAuthority";
import {
  getCurrentWorkspaceIdentity,
  getWorkspaceBindingRevision,
  subscribeCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import i18next from "@/lib/i18n";
import { useLintConfigStore } from "./lintConfigStore";
import { resolveLintLanguage } from "./types";
import type { Diagnostic, Utf16Range } from "./types";
import { scanProject, type ScannedScene } from "./projectScan";

/**
 * A deferred "open scene, then jump to this range" action. Written by
 * the panel when the user clicks a project-mode diagnostic for a
 * non-current scene; consumed by the editor after it finishes
 * loading that scene's content.
 */
export interface PendingJump {
  sceneId: string;
  range: Utf16Range;
}

export type ScanPhase = "idle" | "running" | "done" | "cancelled" | "error";

interface ScanOwner {
  projectId: string;
  projectRevision: number;
  workspaceRevision: number;
  controller: AbortController;
  /** 直近の完了分の無効化。再検査中の修正とは分けておく。 */
  invalidatedSceneIds: Set<string>;
  changedDuringScan: Set<string>;
}

interface LintProjectState {
  owner: ScanOwner | null;
  phase: ScanPhase;
  completed: number;
  total: number;
  currentSceneId: string | null;
  currentSceneTitle: string | null;
  scenes: ScannedScene[];
  fatalError: string | null;
  /** Timestamp when this result set was produced (for UI freshness hint). */
  completedAt: number | null;

  start: (projectId: string) => Promise<void>;
  cancel: () => void;
  clear: () => void;
  invalidateScene: (sceneId: string, owner: ScanOwner | null) => void;
  /**
   * Replace a scanned scene's diagnostics in place. `sceneText` may be
   * passed when the scene body changed (e.g. after a Fix re-lint) so the
   * stored text stays consistent with the new diagnostic offsets — later
   * ignore-matching slices the snippet at each range out of `sceneText`.
   */
  replaceSceneDiagnostics: (
    sceneId: string,
    diagnostics: Diagnostic[],
    sceneText?: string,
  ) => void;
  /** Request a scene open + jump. Consumed once by useLinter. */
  pendingJump: PendingJump | null;
  requestJump: (jump: PendingJump) => void;
  consumeJump: (sceneId: string) => PendingJump | null;
}

function isCurrent(owner: ScanOwner): boolean {
  return (
    owner.projectId === getLoadedProjectId() &&
    owner.projectRevision === getProjectRevision() &&
    owner.workspaceRevision === getWorkspaceBindingRevision()
  );
}

/** 完了した検査のうち、無効化されていない場面の指摘は引き続き使える。 */
export function completedProjectScan(
  state: LintProjectState,
): ScannedScene[] | null {
  return state.phase === "done" && state.owner && isCurrent(state.owner)
    ? state.scenes
    : null;
}

/** 無効化した場面を含む範囲は、指摘が残っていなくても検査済みではない。 */
export function projectScanStatus(
  state: LintProjectState,
  folderSceneIds: readonly string[] | null,
): "current" | "invalidated" | "incomplete" {
  if (!state.owner || !isCurrent(state.owner)) return "incomplete";
  const { invalidatedSceneIds } = state.owner;
  if (
    invalidatedSceneIds.size > 0 &&
    (folderSceneIds === null ||
      folderSceneIds.some((id) => invalidatedSceneIds.has(id)))
  ) {
    return "invalidated";
  }
  return state.phase === "done" ? "current" : "incomplete";
}

const emptyScan = {
  owner: null,
  phase: "idle" as const,
  completed: 0,
  total: 0,
  currentSceneId: null,
  currentSceneTitle: null,
  scenes: [],
  fatalError: null,
  completedAt: null,
  pendingJump: null,
};

export const useLintProjectStore = create<LintProjectState>()((set, get) => ({
  ...emptyScan,

  requestJump: (jump) => set({ pendingJump: jump }),

  consumeJump: (sceneId) => {
    const { pendingJump } = get();
    if (!pendingJump || pendingJump.sceneId !== sceneId) return null;
    set({ pendingJump: null });
    return pendingJump;
  },

  start: async (projectId) => {
    if (projectId !== getLoadedProjectId() || !getCurrentWorkspaceIdentity())
      return;
    const previous = get().owner;
    if (previous && get().phase === "running" && isCurrent(previous)) return;
    previous?.controller.abort();
    // 同じ作品の再検査も、実行ごとの owner の参照で区別する。
    const owner = {
      projectId,
      projectRevision: getProjectRevision(),
      workspaceRevision: getWorkspaceBindingRevision(),
      controller: new AbortController(),
      invalidatedSceneIds:
        previous && isCurrent(previous)
          ? previous.invalidatedSceneIds
          : new Set<string>(),
      changedDuringScan: new Set<string>(),
    };
    const cfgStore = useLintConfigStore.getState();
    if (!cfgStore.isLoaded) {
      set({
        ...emptyScan,
        owner,
        phase: "error",
        fatalError: i18next.t(
          "lint.error.configLoadingWait",
          "設定の読み込み待ちです",
        ),
      });
      return;
    }
    const effective = cfgStore.getEffective();
    const language = resolveLintLanguage();
    if (!effective.enabled) {
      set({
        ...emptyScan,
        owner,
        phase: "error",
        fatalError: i18next.t(
          "lint.error.linterDisabled",
          "Linter が無効化されています",
        ),
      });
      return;
    }
    const codexRule = effective.rules["codex/name-inconsistency"];
    const includeCodex = Boolean(codexRule && codexRule.enabled !== false);

    set({ ...emptyScan, owner, phase: "running" });
    const canPublish = () => {
      if (get().owner !== owner || get().phase !== "running") return false;
      if (isCurrent(owner)) return true;
      get().clear();
      return false;
    };

    const result = await scanProject({
      projectId,
      language,
      baseConfig: cfgStore.getWireConfig(),
      includeCodex,
      signal: owner.controller.signal,
      onProgress: (progress) => {
        if (canPublish()) set(progress);
      },
      onSceneComplete: (scene) => {
        if (canPublish() && !owner.changedDuringScan.has(scene.sceneId))
          set((s) => ({ scenes: [...s.scenes, scene] }));
      },
    });

    if (!canPublish()) return;

    if (result.fatalError) {
      set({
        phase: "error",
        fatalError: result.fatalError,
        completedAt: Date.now(),
      });
      return;
    }
    // 全章検査を完走したときだけ、検査中に再び古くなった場面に入れ替える。
    if (result.finished) owner.invalidatedSceneIds = owner.changedDuringScan;
    set({
      phase: result.finished ? "done" : "cancelled",
      scenes: result.scenes.filter(
        (scene) => !owner.changedDuringScan.has(scene.sceneId),
      ),
      completedAt: Date.now(),
      currentSceneId: null,
      currentSceneTitle: null,
    });
  },

  cancel: () => {
    if (get().phase !== "running") return;
    get().owner?.controller.abort();
    set({
      phase: "cancelled",
      completedAt: Date.now(),
      currentSceneId: null,
      currentSceneTitle: null,
      pendingJump: null,
    });
  },

  clear: () => {
    get().owner?.controller.abort();
    set(emptyScan);
  },

  invalidateScene: (sceneId, owner) => {
    if (!owner || get().owner !== owner || !isCurrent(owner)) return;
    if (get().phase === "running") owner.changedDuringScan.add(sceneId);
    else if (get().phase === "done") owner.invalidatedSceneIds.add(sceneId);
    set((s) => ({
      scenes: s.scenes.filter((scene) => scene.sceneId !== sceneId),
    }));
  },

  replaceSceneDiagnostics: (sceneId, diagnostics, sceneText) => {
    set((s) => ({
      scenes: s.scenes.map((scn) =>
        scn.sceneId === sceneId
          ? {
              ...scn,
              diagnostics,
              ...(sceneText !== undefined ? { sceneText } : {}),
            }
          : scn,
      ),
    }));
  },
}));

// 作業場の束縛解除は作品の同期リセットより先に起きる。
function discardOldScan() {
  const { owner, clear } = useLintProjectStore.getState();
  if (owner && !isCurrent(owner)) clear();
}
subscribeCurrentWorkspaceIdentity(discardOldScan);
subscribeCurrentProjectChange(discardOldScan);

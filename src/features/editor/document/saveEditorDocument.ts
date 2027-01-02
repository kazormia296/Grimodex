import { DOMSerializer } from "@tiptap/pm/model";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { uiUpdateEvent } from "@/features/agent-writes/event";
import {
  persistSceneBody,
  type PersistedSceneBody,
} from "@/features/editor/persistSceneBody";
import { writtenVersionOf } from "@/features/codex/writtenVersion";
import { useCodexStore } from "@/features/codex/codexStore";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { beatsForBodySave } from "../beat/unplacedBeatBasis";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { saveOutcomeCause, type VersionedSaveOutcome } from "@/lib/saveOutcome";
import type { AgentWriteResult } from "@/features/agent-writes/event";
import { AlreadyNotifiedSaveError } from "./saveErrors";
import type { LoadedEditorBinding } from "./types";
import type { SceneBodyBaseline } from "../sceneBodySaveRetry";
import type { RemovedForeshadowMarks } from "@/../electron/shared/removedForeshadowMarks";
import {
  openOwnSaveCapture,
  type TimelapseDocumentRef,
  type TimelapseOwnSaveCapture,
} from "@/features/timelapse/documentCoverage";
import type { TimelapseDocumentIdentity } from "@/features/timelapse/bodyWriteMode";
import { isElectron } from "@/lib/shell";
import { blockProseRedo } from "../inlineAi/proseRedoGuard";
import { proseRevertWatch } from "../inlineAi/proseRevertWatch";

export interface TimelapseDocumentSaveOptions {
  /** Accepted doc.step capability from the loaded editor session. */
  timelapseDocument?: TimelapseDocumentRef;
  /** Structural identity used by replacement fallback. */
  timelapseDocumentIdentity?: TimelapseDocumentIdentity;
  /** Draft admitted before a lifecycle lease began draining autosaves. */
  preexistingDraft?: boolean;
}

export interface EditorDocumentServices {
  persistSceneBody: (
    id: string,
    doc: ProseMirrorNode,
    options: {
      baseVersion: number;
      sceneBodyBaseline?: SceneBodyBaseline;
      timelapseDocument?: TimelapseDocumentRef;
      timelapseDocumentIdentity?: TimelapseDocumentIdentity;
      preexistingDraft?: boolean;
      writer?: "editor-autosave";
      unplacedBeatsDoc: string;
      proseStagingId?: string;
      proseRevertStagingId?: string;
      timelapseSteps?: readonly unknown[];
    },
  ) => Promise<PersistedSceneBody>;
  /** 場面の保存が書き戻す未配置ビート。`persistSceneBody` を呼ぶ時点で読む。 */
  readUnplacedBeatsDoc: (sceneId: string) => string;
  updateCodexPhase: (
    phaseId: string,
    data: { contentOverride: string },
    options: {
      baseVersion: number;
      timelapseDocument?: TimelapseDocumentRef;
      preexistingDraft?: boolean;
      onConflict?: () => void;
      onFailure?: (cause: unknown) => void;
    },
  ) => Promise<CodexEntryPhase | null>;
  updateCodexText: (
    id: string,
    data: { content: string },
    options: {
      baseVersion: number;
      timelapseDocument?: TimelapseDocumentRef;
      preexistingDraft?: boolean;
      /** 本文の捕捉と同じ同期区間で開いた hold。store／api が引き取る（EAR-24）。 */
      ownSaveCapture?: TimelapseOwnSaveCapture;
    },
  ) => Promise<VersionedSaveOutcome>;
  updateSnippet: (
    id: string,
    data: { content: string },
    options: {
      baseVersion: number;
      timelapseDocument?: TimelapseDocumentRef;
      preexistingDraft?: boolean;
      /** 本文の捕捉と同じ同期区間で開いた hold。store／api が引き取る（EAR-24）。 */
      ownSaveCapture?: TimelapseOwnSaveCapture;
    },
  ) => Promise<VersionedSaveOutcome>;
  updateChronicleEvent: (
    input: {
      eventId: string;
      detail: string;
      baseVersion: number;
    },
    options?: { preexistingDraft?: boolean },
  ) => Promise<AgentWriteResult>;
  serializeSnippet: (doc: ProseMirrorNode) => string;
}

export interface StagedProseSave {
  stagingId: string;
  steps: readonly unknown[];
  unplacedBeatsDoc: string;
  beforeSend: () => void;
}

export interface SaveEditorDocumentResult {
  binding: LoadedEditorBinding;
  persistedSceneBody?: PersistedSceneBody;
  sceneBodyBaseline?: SceneBodyBaseline;
}

/**
 * Codex 本文・断片の保存で、本文を捕捉する同じ同期区間に自分の保存の hold を開く
 * （EAR-24）。identity が無い（descriptor 未確定）なら開かず、従来の経路に倒す。
 * release は呼び手の finally（冪等）。api に届いた場合は内側でも release される。
 */
function openBodyOwnSaveCapture(
  timelapseOptions: TimelapseDocumentSaveOptions,
): TimelapseOwnSaveCapture | undefined {
  const identity = timelapseOptions.timelapseDocumentIdentity;
  if (!identity) return undefined;
  return openOwnSaveCapture({
    projectId: identity.projectId,
    document: identity,
  });
}

/** Serialize with the same ProseMirror schema used by the live editor. */
export function serializeSnippet(doc: ProseMirrorNode): string {
  if (typeof document === "undefined") {
    throw new Error("snippet serialization requires a DOM document");
  }
  const container = document.createElement("div");
  const fragment = DOMSerializer.fromSchema(doc.type.schema).serializeFragment(
    doc.content,
    { document },
  );
  container.appendChild(fragment);
  return container.innerHTML;
}

export const defaultEditorDocumentServices: EditorDocumentServices = {
  persistSceneBody,
  readUnplacedBeatsDoc: (sceneId) =>
    JSON.stringify(useUnplacedBeatsStore.getState().getBeats(sceneId)),
  updateCodexPhase: (phaseId, data, options) =>
    usePhaseStore.getState().updatePhase(phaseId, data, {
      ...options,
      onConflict: options.onFailure,
    }),
  updateCodexText: (id, data, options) =>
    useCodexStore.getState().updateText(id, data, options),
  updateSnippet: (id, data, options) =>
    useSnippetStore.getState().update(id, data, options),
  // This editor session advances its own loadedVersion from the returned
  // result; notifying it as an external writer would create a self-conflict.
  updateChronicleEvent: (input, options) =>
    uiUpdateEvent(input, {
      suppressDocumentNotification: true,
      ...(options?.preexistingDraft ? { preexistingDraft: true } : {}),
    }),
  serializeSnippet,
};

/**
 * Persist the document through the backend selected by the last successful
 * load. This function owns routing only; scene side effects remain in
 * persistSceneBody and store-level OCC/history behavior remains in each store.
 */
export async function saveEditorDocument(
  binding: LoadedEditorBinding,
  doc: ProseMirrorNode,
  services: EditorDocumentServices = defaultEditorDocumentServices,
  {
    sceneBodyBaseline,
    removedForeshadowMarks,
    stagedProse,
    ...timelapseOptions
  }: TimelapseDocumentSaveOptions & {
    sceneBodyBaseline?: SceneBodyBaseline;
    removedForeshadowMarks?: RemovedForeshadowMarks;
    stagedProse?: StagedProseSave;
  } = {},
): Promise<SaveEditorDocumentResult> {
  switch (binding.kind) {
    case "tree": {
      const unplacedBeatsDoc = beatsForBodySave(
        binding.id,
        stagedProse?.unplacedBeatsDoc ??
          services.readUnplacedBeatsDoc(binding.id),
        sceneBodyBaseline,
      );
      const watch =
        !stagedProse &&
        binding.storage === "database" &&
        binding.nodeType === "scene" &&
        isElectron()
          ? proseRevertWatch.get(binding.id)
          : undefined;
      const matched =
        watch &&
        proseRevertWatch.consume(binding.id, JSON.stringify(doc.toJSON()));
      const proseRevertStagingId =
        binding.loadedVersion != null ? matched : undefined;
      const releaseRedo =
        proseRevertStagingId && watch?.editor
          ? blockProseRedo(watch.editor)
          : undefined;
      let persistedSceneBody: PersistedSceneBody | undefined;
      try {
        persistedSceneBody = await services.persistSceneBody(binding.id, doc, {
          baseVersion: binding.loadedVersion,
          ...timelapseOptions,
          // この関数の呼び手は作者自身の editor の autosave だけ（EAR-1）。
          // 外部の書き換えは persistSceneBody を直接呼び、既定の fence を使う。
          writer: "editor-autosave",
          ...(sceneBodyBaseline &&
          binding.storage === "database" &&
          binding.nodeType === "scene"
            ? { sceneBodyBaseline }
            : {}),
          ...(removedForeshadowMarks && { removedForeshadowMarks }),
          unplacedBeatsDoc,
          ...(stagedProse && {
            proseStagingId: stagedProse.stagingId,
            timelapseSteps: stagedProse.steps,
            beforeStagedProseSend: stagedProse.beforeSend,
          }),
          ...(proseRevertStagingId && { proseRevertStagingId }),
        });
      } finally {
        if (!persistedSceneBody?.proseReverted) releaseRedo?.();
      }
      return {
        binding: {
          ...binding,
          loadedVersion: persistedSceneBody.contentVersion,
        },
        persistedSceneBody,
        ...(binding.storage === "database" &&
          binding.nodeType === "scene" && {
            sceneBodyBaseline: {
              version: persistedSceneBody.contentVersion,
              contentJson: persistedSceneBody.contentJson,
              unplacedBeatsDoc,
            },
          }),
      };
    }

    case "codex": {
      // 本文の snapshot（toJSON）と同じ同期区間で hold を開く。await を挟まない（EAR-24）。
      // phase の保存は fence を取らない（phaseApi は runOrdinaryTimelapseMutation）ので hold は要らない。
      const capture = binding.phaseId
        ? undefined
        : openBodyOwnSaveCapture(timelapseOptions);
      try {
        const content = JSON.stringify(doc.toJSON());
        return await saveCodexDocument(
          binding,
          content,
          services,
          timelapseOptions,
          capture,
        );
      } finally {
        capture?.release();
      }
    }

    case "snippet": {
      const capture = openBodyOwnSaveCapture(timelapseOptions);
      try {
        const outcome = await services.updateSnippet(
          binding.id,
          { content: services.serializeSnippet(doc) },
          {
            baseVersion: binding.loadedVersion,
            ...(timelapseOptions.timelapseDocument
              ? { timelapseDocument: timelapseOptions.timelapseDocument }
              : {}),
            ...(timelapseOptions.preexistingDraft
              ? { preexistingDraft: true }
              : {}),
            ...(capture ? { ownSaveCapture: capture } : {}),
          },
        );
        if (!outcome.persisted) {
          throw new AlreadyNotifiedSaveError(
            `snippet save not persisted: ${binding.id}`,
            { cause: saveOutcomeCause(outcome) },
          );
        }
        return {
          binding: { ...binding, loadedVersion: outcome.version },
        };
      } finally {
        capture?.release();
      }
    }

    case "chronicle-event": {
      const input = {
        eventId: binding.id,
        detail: JSON.stringify(doc.toJSON()),
        baseVersion: binding.loadedVersion,
      };
      const result = await (timelapseOptions.preexistingDraft
        ? services.updateChronicleEvent(input, { preexistingDraft: true })
        : services.updateChronicleEvent(input));
      return {
        binding: { ...binding, loadedVersion: result.version },
      };
    }
  }
}

async function saveCodexDocument(
  binding: Extract<LoadedEditorBinding, { kind: "codex" }>,
  content: string,
  services: EditorDocumentServices,
  timelapseOptions: TimelapseDocumentSaveOptions,
  capture: TimelapseOwnSaveCapture | undefined,
): Promise<SaveEditorDocumentResult> {
  if (binding.phaseId) {
    let phaseCause: unknown;
    const updated = await services.updateCodexPhase(
      binding.phaseId,
      { contentOverride: content },
      {
        baseVersion: binding.loadedVersion,
        ...(timelapseOptions.preexistingDraft
          ? { preexistingDraft: true }
          : {}),
        ...(binding.restoredFrom && {
          onConflict: () => {
            phaseCause = new Error("Phase version conflict");
          },
        }),
        onFailure: (cause) => {
          phaseCause = cause;
        },
      },
    );
    if (!updated) {
      throw new AlreadyNotifiedSaveError(
        `Codex phase save not persisted: ${binding.phaseId}`,
        { cause: phaseCause },
      );
    }
    // 読み直した行でなく、この書込みが作った版を持つ。間の外の書込みを含む版を
    // 持つと、次の保存が外の本文を上書きする。
    return {
      binding: { ...binding, loadedVersion: writtenVersionOf(updated) },
    };
  }
  const outcome = await services.updateCodexText(
    binding.id,
    { content },
    {
      baseVersion: binding.loadedVersion,
      ...(timelapseOptions.timelapseDocument
        ? { timelapseDocument: timelapseOptions.timelapseDocument }
        : {}),
      ...(timelapseOptions.preexistingDraft ? { preexistingDraft: true } : {}),
      ...(capture ? { ownSaveCapture: capture } : {}),
    },
  );
  if (!outcome.persisted) {
    throw new AlreadyNotifiedSaveError(
      `Codex save not persisted: ${binding.id}`,
      { cause: saveOutcomeCause(outcome) },
    );
  }
  return {
    binding: { ...binding, loadedVersion: outcome.version },
  };
}

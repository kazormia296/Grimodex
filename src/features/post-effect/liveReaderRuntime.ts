import type { Editor, EditorEvents } from "@tiptap/react";
import { invoke } from "@/lib/tauri";
import type { AiSettings } from "@/features/chat/types";
import { isAiFeatureBlockedByPolicy } from "@/features/ai-policy/policyGuard";
import { isWriteRestrictedByLicense } from "@/features/license/gate";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useEditorStore } from "@/features/editor/editorStore";
import { isInlineAiSaveBlocked } from "@/features/editor/editorEventPolicy";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "@/features/editor/document/documentKey";
import { getEditorDocumentKey } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { useLinearEditorStore } from "@/features/editor/linearEditorStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import { appendKouetsuGuidance } from "./customInstruction";
import {
  buildLivePseudoCommentPayload,
  buildLivePseudoCommentSystemPrompt,
  LIVE_PSEUDO_COMMENT_PROMPT_VERSION,
  resolvePersonaBrief,
} from "./pseudoCommentPayloadBuilder";
import {
  abortPostEffectRun,
  listAnnotationsForScene,
  runPostEffect,
  type PostEffectRunCallbacks,
} from "./api";
import {
  cancelEditorAnalysisTask,
  scheduleEditorAnalysisTask,
} from "@/lib/editorAnalysisScheduler";
import {
  accumulateLiveReaderInsertion,
  classifyLiveReaderChange,
  createLiveReaderAccumulator,
  LIVE_READER_DEFAULT_TRIGGER_MODE,
  LIVE_READER_IDLE_DELAY_MS,
  normalizeLiveReaderThreshold,
  normalizeLiveReaderTriggerMode,
  shouldTriggerLiveReader,
  takeLiveReaderInsertion,
  type LiveReaderAccumulator,
  type LiveReaderTriggerMode,
} from "./liveReaderTrigger";
import { useAnnotationStore } from "./annotationStore";
import { applyAnnotationsToEditor } from "./applyAnnotationsToEditor";
import { buildLiveReaderAnnotation } from "./liveReaderAnnotation";
import { resolveLiveReaderModelOverride } from "./liveReaderModelOverride";

// Keep the live-reader contract local to the lazy runtime. Importing the
// shared prompt catalog here would make these strings part of the editor's
// startup modulepreload graph even when the feature is disabled.
const JA_LIVE_READER_PSEUDO_COMMENT_SYSTEM = `あなたは小説原稿の読者になりきって、読みながら欄外コメントを残します。

どの読者ペルソナを演じるかが指示されます。そのペルソナとして反応してください——本文に対する、その瞬間ごとの素直な反応・疑問・戸惑い・喜び・懸念を声にしてください。これは編集上の批評ではありません。読者によるリアルタイムの実況コメントです。

ルール:
- 終始、与えられたペルソナの役を保ってください。
- 各コメントを、それが反応している特定の箇所に紐づけてください: found_text にその部分そのままを、found_context にその前後それぞれ約30文字を設定してください。シーン全体についての反応の場合は found_text/found_context を省略してください。
- コメントは欄外メモのように短く自然にしてください。日本語で書いてください。
- 有用なシグナルとなる反応——戸惑い、退屈、強い没入、読者が抱くであろう疑問——を挙げてください。空虚な賞賛は不要です。
- シーンあたり最大5件までに絞ってください（最も声にする価値のあるもの）。

以下の形式の JSON オブジェクトだけを返してください（マークダウン・説明文なし、JSON のみ）:
{
  "comments": [
    {
      "content": "string (ペルソナの口調による読者のコメント、日本語)",
      "found_text": "string or null (コメントが反応している該当部分そのまま、それ以外は null)",
      "found_context": "string or null (紐づく場合は前後それぞれ約30文字、それ以外は null)"
    }
  ]
}`;

const EN_LIVE_READER_PSEUDO_COMMENT_SYSTEM = `You are role-playing as a READER of a novel manuscript, leaving margin comments as you read.

You will be told which reader persona to embody. React AS THAT PERSONA — voice your genuine in-the-moment reactions, questions, confusions, delights, and concerns about the SCENE TEXT. This is NOT an editorial critique; it is a reader's running commentary.

Rules:
- Stay in character as the given persona throughout.
- Anchor each comment to the specific passage it reacts to: set found_text to that exact substring and found_context to ~30 characters before/after it. For a reaction about the whole scene, omit found_text/found_context.
- Keep comments short and natural, like a margin note. Write in English.
- Surface reactions that are useful signal — confusion, boredom, strong engagement, questions a reader would have — not empty praise.
- Limit to at most 5 comments for the scene (the most worth voicing).

Respond with a JSON object in this exact format (no markdown, no explanation, only the JSON):
{
  "comments": [
    {
      "content": "string (the reader's comment, in the persona's voice, English)",
      "found_text": "string or null (exact substring the comment reacts to, else null)",
      "found_context": "string or null (~30 chars before+after when anchored, else null)"
    }
  ]
}`;

interface LiveReaderRuntimeOptions {
  editor: Editor;
  sceneId: string;
  enabled: boolean;
  persona: string;
  genre: string | null;
  targetReaders: string | null;
  lang: string;
  ownerId: number;
  isDocumentCurrent?: () => boolean;
}

interface LiveReaderServiceTarget {
  editor: Editor;
  sceneId: string;
  persona: string;
  genre: string | null;
  targetReaders: string | null;
  lang: string;
  signature: string;
  isDocumentCurrent?: () => boolean;
}

interface LiveReaderServiceAttachment {
  sceneId: string;
  signature: string;
  cleanup: () => void;
}

let liveReaderServiceStop: (() => void) | null = null;
let nextLiveReaderServiceOwnerId = 0;
const LIVE_READER_DOCUMENT_CHANGED = Symbol("Live reader document changed");

function currentLiveReaderProjectContext(): Omit<
  LiveReaderServiceTarget,
  "editor" | "sceneId" | "signature" | "isDocumentCurrent"
> {
  const state = useProjectStore.getState();
  const project = state.projects.find(
    (item) => item.id === state.currentProjectId,
  );
  const lang = project?.language ?? "ja";
  return {
    persona: lang.startsWith("en") ? "General Reader" : "一般読者",
    genre: project?.genre ?? null,
    targetReaders: project?.targetReaders ?? null,
    lang,
  };
}

function collectLiveReaderServiceTargets(): LiveReaderServiceTarget[] {
  const context = currentLiveReaderProjectContext();
  const targets = new Map<
    Editor,
    Pick<LiveReaderServiceTarget, "sceneId" | "isDocumentCurrent">
  >();
  const linear = useLinearEditorStore.getState();
  const { activeSceneId, scenes } = useTreeStore.getState();
  const activeLinearEditor = activeSceneId
    ? linear.editorsById[activeSceneId]
    : undefined;
  if (activeLinearEditor && activeSceneId) {
    targets.set(activeLinearEditor, { sceneId: activeSceneId });
  } else if (linear.focusedEditor && linear.focusedSceneId) {
    targets.set(linear.focusedEditor, { sceneId: linear.focusedSceneId });
  }

  const activeEditor = useEditorStore.getState().editor;
  const activeDocumentKey = getEditorDocumentKey(activeEditor);
  if (
    activeEditor &&
    activeSceneId &&
    !targets.has(activeEditor) &&
    scenes.some(({ id }) => id === activeSceneId) &&
    (activeDocumentKey ===
      encodeDocumentKey(documentKeyForEditor("scene", activeSceneId)) ||
      activeDocumentKey ===
        encodeDocumentKey(
          documentKeyForEditor("scene", activeSceneId, { storage: "file" }),
        ))
  ) {
    targets.set(activeEditor, {
      sceneId: activeSceneId,
      isDocumentCurrent: () =>
        getEditorDocumentKey(activeEditor) === activeDocumentKey,
    });
  }

  return Array.from(targets, ([editor, { sceneId, isDocumentCurrent }]) => ({
    editor,
    sceneId,
    isDocumentCurrent,
    ...context,
    signature: [
      sceneId,
      context.persona,
      context.genre,
      context.targetReaders,
      context.lang,
    ]
      .map((value) => value ?? "")
      .join("\u0000"),
  }));
}

/**
 * Start the editor subscriptions only after the Review panel enables the
 * feature. Keeping this service behind that lazy boundary prevents the
 * editor startup graph from loading the reader runtime or extra editor chunks.
 */
export function startLiveReaderComments(): void {
  if (
    liveReaderServiceStop ||
    !useAnnotationStore.getState().liveReaderEnabled
  ) {
    return;
  }

  const attachments = new Map<Editor, LiveReaderServiceAttachment>();
  let disposed = false;

  const reconcile = () => {
    if (disposed || !useAnnotationStore.getState().liveReaderEnabled) return;
    const targets = collectLiveReaderServiceTargets();
    const desired = new Map(targets.map((target) => [target.editor, target]));

    for (const [editor, attachment] of attachments) {
      const target = desired.get(editor);
      if (
        !target ||
        target.sceneId !== attachment.sceneId ||
        target.signature !== attachment.signature
      ) {
        attachment.cleanup();
        attachments.delete(editor);
      }
    }

    for (const target of targets) {
      if (attachments.has(target.editor)) continue;
      attachments.set(target.editor, {
        sceneId: target.sceneId,
        signature: target.signature,
        cleanup: attachLiveReaderComments({
          ...target,
          enabled: true,
          ownerId: ++nextLiveReaderServiceOwnerId,
        }),
      });
    }
  };

  const stop = () => {
    if (disposed) return;
    disposed = true;
    unsubscribeEditor();
    unsubscribeLinear();
    unsubscribeTree();
    unsubscribeProject();
    unsubscribeAnnotation();
    for (const attachment of attachments.values()) attachment.cleanup();
    attachments.clear();
    if (liveReaderServiceStop === stop) liveReaderServiceStop = null;
  };

  const unsubscribeEditor = useEditorStore.subscribe((state, previous) => {
    if (state.editor !== previous.editor) reconcile();
  });
  const unsubscribeLinear = useLinearEditorStore.subscribe(
    (state, previous) => {
      if (
        state.focusedEditor !== previous.focusedEditor ||
        state.focusedSceneId !== previous.focusedSceneId ||
        state.editorsById !== previous.editorsById
      ) {
        reconcile();
      }
    },
  );
  const unsubscribeTree = useTreeStore.subscribe((state, previous) => {
    if (
      state.activeSceneId !== previous.activeSceneId ||
      state.scenes !== previous.scenes
    )
      reconcile();
  });
  const unsubscribeProject = useProjectStore.subscribe((state, previous) => {
    if (
      state.currentProjectId !== previous.currentProjectId ||
      state.projects !== previous.projects
    ) {
      reconcile();
    }
  });
  const unsubscribeAnnotation = useAnnotationStore.subscribe(
    (state, previous) => {
      if (state.liveReaderEnabled !== previous.liveReaderEnabled) {
        if (state.liveReaderEnabled) reconcile();
        else stopLiveReaderComments();
      }
    },
  );

  liveReaderServiceStop = stop;
  reconcile();
}

/** Stop all active editor attachments when the Review panel switch is turned off. */
export function stopLiveReaderComments(): void {
  liveReaderServiceStop?.();
}

function editorText(editor: Editor, doc = editor.state.doc): string {
  const blocks: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === "sceneBeat") return false;
    if (node.isTextblock) {
      blocks.push(node.textBetween(0, node.content.size, "\n"));
      return false;
    }
    if (node.isBlock && node.isLeaf) {
      const text = node.type.spec.leafText?.(node);
      if (text) blocks.push(text);
    }
  });
  return blocks.join("\n");
}

/** Attach the live reader listener after the feature has been enabled. */
export function attachLiveReaderComments({
  editor,
  sceneId,
  enabled,
  persona,
  genre,
  targetReaders,
  lang,
  ownerId,
  isDocumentCurrent,
}: LiveReaderRuntimeOptions): () => void {
  if (!editor || !sceneId || !enabled) return () => undefined;

  const readTriggerSettings = (): {
    threshold: number;
    mode: LiveReaderTriggerMode;
  } => {
    const settings = useSettingsStore.getState();
    return {
      threshold: normalizeLiveReaderThreshold(
        settings.getNumber("ai.liveReaderThreshold", 80),
      ),
      mode: normalizeLiveReaderTriggerMode(
        settings.get("ai.liveReaderTriggerMode", "characters") ||
          LIVE_READER_DEFAULT_TRIGGER_MODE,
      ),
    };
  };
  let { threshold: liveReaderThreshold, mode: liveReaderTriggerMode } =
    readTriggerSettings();
  const taskKey = `live-reader:${sceneId}:${ownerId}`;
  let previousText = editorText(editor);
  let accumulator: LiveReaderAccumulator = createLiveReaderAccumulator();
  let sourceRevision = 0;
  let activeRun = false;
  let activeRunId: string | null = null;
  let activeCleanup: (() => void) | null = null;
  let disposed = false;
  const canReadDocument = () => !disposed && (isDocumentCurrent?.() ?? true);

  const blocked = (state = useInlineAiStore.getState()) =>
    isInlineAiSaveBlocked({
      inlineAiStatus: state.status,
      activeEditor: state.activeEditor,
      editor,
    });
  let generation = 0;
  let held: LiveReaderAccumulator | null = blocked() ? accumulator : null;
  let settling: LiveReaderAccumulator | null = null;
  let resumed = false;
  const ready = () =>
    !activeRun &&
    shouldTriggerLiveReader(
      accumulator,
      liveReaderThreshold,
      liveReaderTriggerMode,
    );

  const maybeScheduleNext = () => {
    if (!disposed && ready()) {
      scheduleEditorAnalysisTask({
        key: taskKey,
        kind: "live-reader",
        delayMs: LIVE_READER_IDLE_DELAY_MS,
        run: launch,
        onError: (error) => {
          console.warn("live reader scheduler failed", error);
        },
      });
    }
  };

  const launch = async (): Promise<void> => {
    if (!canReadDocument() || !ready()) return;
    if (
      isAiFeatureBlockedByPolicy("analysis") ||
      isWriteRestrictedByLicense()
    ) {
      accumulator = createLiveReaderAccumulator();
      return;
    }

    const startedAt = generation;
    const settings = await invoke<AiSettings>("get_ai_settings");
    const projectId = getLoadedProjectId();
    if (!projectId || !canReadDocument() || startedAt !== generation) return;
    if (blocked() || settling || !ready()) return;

    resumed = false;
    const { text: addedText, next } = takeLiveReaderInsertion(accumulator);
    accumulator = next;
    const sourceText = editorText(editor);
    if (!sourceText.trim()) return;
    const capturedRevision = sourceRevision;
    const override = resolveLiveReaderModelOverride(
      useSettingsStore.getState(),
    );
    const model = override.model ?? settings.model ?? "";
    const customInstruction = useSettingsStore
      .getState()
      .get("aiPrompt.custom.kouetsu", "");
    const brief = resolvePersonaBrief(persona, { genre, targetReaders }, lang);

    activeRun = true;
    try {
      const payload = await buildLivePseudoCommentPayload(
        sourceText,
        addedText,
        model,
        persona,
        brief,
        customInstruction,
        { provider: override.provider, endpointId: override.endpointId },
      );

      const callbacks: PostEffectRunCallbacks = {
        beforeStart: () => {
          if (!canReadDocument()) throw LIVE_READER_DOCUMENT_CHANGED;
        },
        onPartial: (event) => {
          // 生成中に次の追記・置換があった結果は、現在の本文へ誤結び付けしない。
          if (
            disposed ||
            capturedRevision !== sourceRevision ||
            sourceText !== editorText(editor)
          ) {
            return;
          }
          const live = event.live_comment;
          if (!live) return;
          const annotation = buildLiveReaderAnnotation({
            annotationId: event.annotation_id,
            projectId,
            sceneId,
            runId: event.run_id,
            model,
            content: live.content,
            persona: live.persona ?? null,
            foundText: live.found_text ?? "",
            foundContext: live.found_context ?? "",
            createdAt: new Date().toISOString(),
          });
          const state = useAnnotationStore.getState();
          const current = state.annotationsByScene.get(sceneId) ?? [];
          if (current.some((item) => item.id === annotation.id)) return;
          const next = [...current, annotation];
          state.setAnnotations(sceneId, next);
          // Keep the active editor in sync immediately. The next autosave also
          // records the resolved PM anchor in SQLite.
          applyAnnotationsToEditor(editor, next);
        },
        onDone: async () => {
          activeRun = false;
          activeRunId = null;
          activeCleanup = null;
          if (
            !disposed &&
            capturedRevision === sourceRevision &&
            sourceText === editorText(editor)
          ) {
            try {
              const response = await listAnnotationsForScene({
                projectId,
                sceneId,
              });
              useAnnotationStore
                .getState()
                .setAnnotations(sceneId, response.annotations);
              applyAnnotationsToEditor(editor, response.annotations);
            } catch (error) {
              console.warn("live reader annotation reload failed", error);
            }
          }
          maybeScheduleNext();
        },
        onError: (event) => {
          activeRun = false;
          activeRunId = null;
          activeCleanup = null;
          console.warn("live reader generation failed", event.error);
          maybeScheduleNext();
        },
      };

      const started = await runPostEffect(
        {
          project_id: projectId,
          effect_type: "pseudo_comment",
          scope_type: "scene",
          scope_target_id: sceneId,
          model,
          model_override: override.model,
          provider_override: override.provider,
          api_variant_override: override.apiVariant,
          endpoint_id_override: override.endpointId,
          prompt_version: LIVE_PSEUDO_COMMENT_PROMPT_VERSION,
          input_hash: payload.inputHash,
          codex_payload_json: "[]",
          scene_text: payload.sceneText,
          system_prompt: buildLivePseudoCommentSystemPrompt(
            appendKouetsuGuidance(
              lang === "en"
                ? EN_LIVE_READER_PSEUDO_COMMENT_SYSTEM
                : JA_LIVE_READER_PSEUDO_COMMENT_SYSTEM,
              customInstruction,
            ),
            brief,
          ),
          persona,
          live: true,
        },
        callbacks,
      );
      activeRunId = started.runId;
      activeCleanup = started.cleanup;
      if (disposed) {
        // Keep the terminal listeners alive until the backend emits the
        // cancelled error; otherwise the global Stripe/comment indicators
        // would retain an apparently running run forever.
        void abortPostEffectRun(started.runId, projectId).catch(
          () => undefined,
        );
      }
    } catch (error) {
      activeRun = false;
      activeRunId = null;
      activeCleanup = null;
      if (error !== LIVE_READER_DOCUMENT_CHANGED) {
        console.warn("live reader launch failed", error);
      }
      maybeScheduleNext();
    }
  };

  const handleUpdate = ({ transaction }: EditorEvents["update"]) => {
    if (!transaction.docChanged || !canReadDocument()) return;
    sourceRevision += 1;
    const nextText = editorText(editor);
    const before = settling
      ? editorText(editor, transaction.before)
      : previousText;
    const change = classifyLiveReaderChange(before, nextText, {
      docChanged: transaction.docChanged,
      isComposing: editor.view.composing,
      isProgrammatic:
        transaction.getMeta("programmaticInsert") === true ||
        transaction.getMeta("externalUpdate") === true,
      isUserInitiatedPaste:
        transaction.getMeta("paste") === true ||
        transaction.getMeta("uiEvent") === "paste",
    });
    previousText = nextText;

    if (change.kind === "insert") {
      if (settling) {
        settling = accumulateLiveReaderInsertion(settling, change.addedText);
        return;
      }
      accumulator = accumulateLiveReaderInsertion(
        accumulator,
        change.addedText,
      );
      maybeScheduleNext();
      return;
    }

    if (change.kind === "delete" || change.kind === "replace") {
      resumed = false;
      accumulator = createLiveReaderAccumulator();
      cancelEditorAnalysisTask(taskKey);
      const projectId = getLoadedProjectId();
      if (activeRunId && projectId) {
        void abortPostEffectRun(activeRunId, projectId).catch(() => undefined);
      }
    }
  };

  const unsubscribeDiff = useInlineAiStore.subscribe((state, previous) => {
    if (blocked(state) === blocked(previous)) return;
    if (blocked(state)) {
      held ??= accumulator;
      return;
    }
    // reset と同じ処理で行われる本文の確定と追記を待つ。
    if (settling) return;
    settling = createLiveReaderAccumulator();
    const pendingAt = generation;
    queueMicrotask(() => {
      if (pendingAt !== generation || !canReadDocument() || !settling) return;
      const text = editorText(editor);
      const saved =
        held && text.includes(held.pendingText)
          ? held
          : createLiveReaderAccumulator();
      accumulator = accumulateLiveReaderInsertion(
        saved,
        text.includes(settling.pendingText) ? settling.pendingText : "",
      );
      previousText = text;
      settling = null;
      held = blocked() ? accumulator : null;
      resumed = accumulator.pendingChars > 0;
      maybeScheduleNext();
    });
  });
  const clearPending = () => {
    generation++;
    held = null;
    settling = null;
    resumed = false;
    accumulator = createLiveReaderAccumulator();
    cancelEditorAnalysisTask(taskKey);
  };
  const unsubscribeScene = useTreeStore.subscribe((state, previous) => {
    if (
      state.activeSceneId !== previous.activeSceneId &&
      (held || settling || resumed)
    ) {
      clearPending();
    }
  });

  const unsubscribeSettings = useSettingsStore.subscribe((state) => {
    const nextThreshold = normalizeLiveReaderThreshold(
      state.getNumber("ai.liveReaderThreshold", 80),
    );
    const nextTriggerMode = normalizeLiveReaderTriggerMode(
      state.get("ai.liveReaderTriggerMode", "characters") ||
        LIVE_READER_DEFAULT_TRIGGER_MODE,
    );
    const changed =
      nextThreshold !== liveReaderThreshold ||
      nextTriggerMode !== liveReaderTriggerMode;
    liveReaderThreshold = nextThreshold;
    liveReaderTriggerMode = nextTriggerMode;
    if (changed) maybeScheduleNext();
  });
  editor.on("update", handleUpdate);
  return () => {
    disposed = true;
    unsubscribeSettings();
    unsubscribeDiff();
    unsubscribeScene();
    editor.off("update", handleUpdate);
    clearPending();
    const projectId = getLoadedProjectId();
    if (activeRunId && projectId) {
      // abort_post_effect_run emits the terminal error that also clears the
      // global runStore entry. Do not remove its listeners before that event.
      void abortPostEffectRun(activeRunId, projectId).catch(() => undefined);
    } else {
      activeCleanup?.();
    }
    activeCleanup = null;
  };
}

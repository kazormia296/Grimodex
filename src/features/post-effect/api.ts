/**
 * api.ts — PostEffects の Tauri コマンドラッパー。
 * 命名は設計書 §Tauri コマンド（想定）に合わせる。
 */

import i18next from "i18next";
import { invoke, listen } from "@/lib/tauri";
import { recordChangeEvent } from "@/features/timelapse/recorder";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { usePostEffectRunStore } from "./runStore";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  ensureNotificationPermission,
  notifyRunTerminalIfUnfocused,
} from "./desktopNotify";
import type {
  PostEffectRun,
  PostEffectAnnotation,
  PostEffectStatus,
  PostEffectType,
  StartPostEffectRunRequest,
  StartPostEffectRunMultiRequest,
  StartPostEffectRunResult,
  AnnotationsForSceneResponse,
  PostEffectProgressEvent,
  PostEffectPartialEvent,
  PostEffectDoneEvent,
  PostEffectErrorEvent,
  SceneLensRecord,
} from "./types";

// ---------------------------------------------------------------------------
// Editor flush
// ---------------------------------------------------------------------------

/**
 * run 起動前に未保存（autosave デバウンス中）の本文を DB へ flush する。
 * PayloadBuilder は treeNodes.content（DB）を読むため、これを挟まないと
 * 直近の編集が scene_text と input_hash の両方から漏れる。
 * sceneId 省略時は開いている dirty タブ全部（split 両グループ）を flush する。
 */
export async function flushPendingSceneSaves(sceneId?: string): Promise<void> {
  const { saveScene } = await import("@/features/editor/editorSaveRegistry");
  if (sceneId !== undefined) {
    await saveScene(sceneId);
    return;
  }
  const ids = [...useEditorSessionStore.getState().dirtyDocumentIds];
  await Promise.all(ids.map((id) => saveScene(id)));
}

// ---------------------------------------------------------------------------
// Run lifecycle
// ---------------------------------------------------------------------------

export async function startPostEffectRun(
  req: StartPostEffectRunRequest,
): Promise<StartPostEffectRunResult> {
  return invokePostEffectStart("start_post_effect_run", req);
}

async function invokePostEffectStart(
  command: "start_post_effect_run" | "start_post_effect_run_multi",
  req: StartPostEffectRunRequest | StartPostEffectRunMultiRequest,
  canDispatch?: PostEffectRunCallbacks["canDispatch"],
): Promise<StartPostEffectRunResult> {
  const workspaceIdentity = getCurrentWorkspaceIdentity();
  if (!workspaceIdentity) {
    throw new Error(
      "POST_EFFECT_WORKSPACE_UNAVAILABLE: no renderer workspace identity",
    );
  }
  const args = { expectedWorkspacePath: workspaceIdentity.path, args: req };
  // beforeStart の非同期処理の後と、IPC キューを出る瞬間の両方で照合する。
  const allow = canDispatch && (() => canDispatch(req.project_id));
  if (allow && !allow()) throw new DOMException("", "AbortError");
  const result = allow
    ? await invoke<StartPostEffectRunResult | null>(command, args, {
        allow,
        cancelledValue: null,
      })
    : await invoke<StartPostEffectRunResult>(command, args);
  if (result === null) throw new DOMException("", "AbortError");
  if (!isCurrentWorkspaceIdentity(workspaceIdentity)) {
    if (allow && !result.from_cache) {
      void abortPostEffectRun(result.run_id, req.project_id).catch(
        () => undefined,
      );
    }
    throw new Error(
      "POST_EFFECT_WORKSPACE_CHANGED: renderer workspace changed during start",
    );
  }
  return result;
}

export async function startPostEffectRunMulti(
  req: StartPostEffectRunMultiRequest,
): Promise<StartPostEffectRunResult> {
  return invokePostEffectStart("start_post_effect_run_multi", req);
}

export async function abortPostEffectRun(
  runId: string,
  projectId: string,
): Promise<void> {
  return invoke<void>("abort_post_effect_run", { runId, projectId });
}

// ---------------------------------------------------------------------------
// Query commands
// ---------------------------------------------------------------------------

export async function listPostEffectRuns(params: {
  projectId: string;
  effectType?: PostEffectType;
  limit?: number;
  offset?: number;
}): Promise<PostEffectRun[]> {
  return invoke<PostEffectRun[]>("list_post_effect_runs", {
    projectId: params.projectId,
    effectType: params.effectType ?? null,
    limit: params.limit ?? 20,
    offset: params.offset ?? 0,
  });
}

export async function listAnnotationsForScene(params: {
  projectId: string;
  sceneId: string;
  status?: PostEffectStatus;
}): Promise<AnnotationsForSceneResponse> {
  return invoke<AnnotationsForSceneResponse>("list_annotations_for_scene", {
    projectId: params.projectId,
    sceneId: params.sceneId,
    status: params.status ?? null,
  });
}

/** Outline オーバーレイ用: scene ごと最新 run の lens (meta_structure) を返す。 */
export async function listSceneLensForProject(
  projectId: string,
): Promise<SceneLensRecord[]> {
  return invoke<SceneLensRecord[]>("list_scene_lens_for_project", {
    projectId,
  });
}

export async function listAnnotationsForProject(params: {
  projectId: string;
  status?: PostEffectStatus;
}): Promise<{ annotations: PostEffectAnnotation[] }> {
  return invoke<{ annotations: PostEffectAnnotation[] }>(
    "list_annotations_for_project",
    {
      projectId: params.projectId,
      status: params.status ?? null,
    },
  );
}

// ---------------------------------------------------------------------------
// Status updates
// ---------------------------------------------------------------------------

export async function updateAnnotationStatus(
  annotationId: string,
  status: PostEffectStatus,
  projectId: string,
): Promise<PostEffectAnnotation> {
  const result = await invoke<PostEffectAnnotation>(
    "update_annotation_status",
    {
      annotationId,
      status,
      projectId,
    },
  );
  recordChangeEvent({
    domain: "review",
    opType: "annotation.status",
    entityType: "post_effect_annotation",
    entityId: annotationId,
    payload: { annotationId, status },
  });
  return result;
}

/** 疑似コメントへの返信を追加する (親の run_id / persona を継承)。 */
export async function replyToAnnotation(params: {
  parentId: string;
  content: string;
  authorRole?: "user" | "ai" | "system";
  projectId: string;
}): Promise<{ id: string }> {
  const result = await invoke<{ id: string }>("reply_to_annotation", {
    args: {
      parent_id: params.parentId,
      content: params.content,
      author_role: params.authorRole ?? "user",
      project_id: params.projectId,
    },
  });
  recordChangeEvent({
    domain: "review",
    opType: "annotation.reply",
    entityType: "post_effect_annotation",
    entityId: params.parentId,
    payload: { parentId: params.parentId },
  });
  return result;
}

/** scene 保存時に AnnotationMark の位置を DB に同期する。 */
export async function savePostEffectAnnotations(params: {
  projectId: string;
  sceneId: string;
  annotations: Array<{
    id: string;
    rangeStart: number;
    rangeEnd: number;
    textSnapshot: string;
  }>;
}): Promise<void> {
  return invoke<void>("save_post_effect_annotations", {
    projectId: params.projectId,
    sceneId: params.sceneId,
    annotations: params.annotations.map((a) => ({
      id: a.id,
      range_start: a.rangeStart,
      range_end: a.rangeEnd,
      text_snapshot: a.textSnapshot,
    })),
  });
}

// ---------------------------------------------------------------------------
// Stream event subscriptions
// ---------------------------------------------------------------------------

export async function onPostEffectProgress(
  handler: (e: PostEffectProgressEvent) => void,
) {
  return listen<PostEffectProgressEvent>("post_effect:progress", handler);
}

export async function onPostEffectPartial(
  handler: (e: PostEffectPartialEvent) => void,
) {
  return listen<PostEffectPartialEvent>("post_effect:partial", handler);
}

function localizeSendDeadline(message: string): string {
  return message.replace(/\bsend_deadline_exceeded\b/g, () =>
    i18next.t("kouetsu.progressToast.sendDeadlineExceeded"),
  );
}

export async function onPostEffectDone(
  handler: (e: PostEffectDoneEvent) => void,
) {
  return listen<PostEffectDoneEvent>("post_effect:done", (e) => {
    const summary = e.summary && localizeSendDeadline(e.summary);
    handler(summary === e.summary ? e : { ...e, summary });
  });
}

export async function onPostEffectError(
  handler: (e: PostEffectErrorEvent) => void,
) {
  return listen<PostEffectErrorEvent>("post_effect:error", (e) => {
    const error = localizeSendDeadline(e.error);
    handler(error === e.error ? e : { ...e, error });
  });
}

// ---------------------------------------------------------------------------
// Convenience: launch + subscribe in one call (like chatApi pattern)
// ---------------------------------------------------------------------------

export interface PostEffectRunCallbacks {
  /** renderer 内だけの同期判定。起動要求の DTO には含めない。 */
  canDispatch?: (projectId: string) => boolean;
  /** Last async guard before the backend start request is dispatched. */
  beforeStart?: () => void | Promise<void>;
  onProgress?: (e: PostEffectProgressEvent) => void;
  onPartial?: (e: PostEffectPartialEvent) => void;
  onDone?: (e: PostEffectDoneEvent) => void;
  onError?: (e: PostEffectErrorEvent) => void;
}

/**
 * start_post_effect_run を fire-and-forget で起動し、イベント購読を設定する。
 *
 * ## 自動 cleanup
 * done / error イベントを受信した時点で**自動的に**全リスナーを解除する。
 * 呼び出し側のハンドラ内で `cleanup()` を呼ぶ必要はない（呼んでも no-op）。
 *
 * これは過去のバグ対策: 呼び出し側コードが
 *   `const { cleanup } = await runPostEffect(req, { onDone: () => cleanup() })`
 * のように cleanup を const 経由で参照していたとき、empty completion など
 * バックエンドが極端に速く done を emit すると、cleanup が TDZ のまま
 * ハンドラが走り ReferenceError → setRunning(false) 未到達 → spinner 永続
 * という race condition が発生していた。
 *
 * 返り値の `cleanup` は早期 abort 時のためだけに残してある。
 */
export async function runPostEffect(
  req: StartPostEffectRunRequest,
  callbacks: PostEffectRunCallbacks,
): Promise<{ runId: string; cleanup: () => void }> {
  const start = () =>
    invokePostEffectStart("start_post_effect_run", req, callbacks.canDispatch);
  return runPostEffectInternal(callbacks, start, {
    projectId: req.project_id,
    effectType: req.effect_type,
    scopeType: req.scope_type,
    scopeTargetId: req.scope_target_id ?? null,
    live: req.live === true,
  });
}

/**
 * start_post_effect_run_multi を fire-and-forget で起動し、イベント購読を設定する。
 * folder / project スコープの複数シーン一括チェック用。
 *
 * `runPostEffect` と同じ自動 cleanup 仕様。
 */
export async function runPostEffectMulti(
  req: StartPostEffectRunMultiRequest,
  callbacks: PostEffectRunCallbacks,
): Promise<{ runId: string; cleanup: () => void }> {
  const start = () =>
    invokePostEffectStart(
      "start_post_effect_run_multi",
      req,
      callbacks.canDispatch,
    );
  return runPostEffectInternal(callbacks, start, {
    projectId: req.project_id,
    effectType: req.effect_type,
    scopeType: req.scope_type,
    scopeTargetId: req.scope_target_id ?? null,
    totalScenes: req.scenes.length,
    live: false,
  });
}

/** runStore へ登録する run のメタ（req から一元的に導出する）。 */
interface RunTrackMeta {
  projectId: string;
  effectType: string;
  scopeType: string;
  scopeTargetId: string | null;
  totalScenes?: number;
  live?: boolean;
}

async function runPostEffectInternal(
  callbacks: PostEffectRunCallbacks,
  starter: () => Promise<StartPostEffectRunResult>,
  meta: RunTrackMeta,
): Promise<{ runId: string; cleanup: () => void }> {
  // unlisteners は terminal handler 内からも触れるよう先に箱だけ用意する
  // (Promise.all 完了前にイベントが来ることはないが、TDZ を避けるため)。
  const unlisteners: Array<() => void> = [];
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    for (const u of unlisteners) {
      try {
        u();
      } catch {
        /* listen 解除失敗は無視 */
      }
    }
  };

  // ---- run_id フィルタリング + 確定前バッファ ----
  // post_effect:* はグローバルチャンネルで全 run のイベントが流れてくる。
  // 以前は無フィルタで購読していたため、並行 run があると他 run の
  // done/error でこの run の terminal handler + cleanup が誤発火し得た。
  // 一方 starter() が run_id を返す前に自 run の done が届くこともある
  // （超高速 completion。上の TDZ コメント参照）ため、単純に「run_id 不明
  // なら捨てる」わけにもいかない。確定前のイベントはバッファし、確定後に
  // 自 run 分だけ順序どおり再生する。
  type Buffered =
    | { kind: "progress"; e: PostEffectProgressEvent }
    | { kind: "partial"; e: PostEffectPartialEvent }
    | { kind: "done"; e: PostEffectDoneEvent }
    | { kind: "error"; e: PostEffectErrorEvent };
  let runId: string | null = null;
  let buffered: Buffered[] | null = [];

  // terminal (done/error) ハンドラを cleanup 自動付与でラップ。
  // ユーザー callback の例外は飲み込み (cleanup を最優先で実行する)。
  const wrapTerminal =
    <T>(fn: (e: T) => void | Promise<void>) =>
    async (e: T) => {
      try {
        await fn(e);
      } catch (err) {
        console.error("post-effect terminal handler error", err);
      } finally {
        cleanup();
      }
    };

  // dispatch = runStore への反映（グローバル進捗表示）+ ユーザー callback。
  // runStore の各 action は run_id を知らないエントリを無視するので、
  // store 側は from_cache（begin しない）でも安全。
  const dispatchProgress = (e: PostEffectProgressEvent) => {
    usePostEffectRunStore.getState().updateProgress(e.run_id, {
      stage: e.stage,
      progress: e.progress,
      message: e.message ?? null,
    });
    callbacks.onProgress?.(e);
  };
  const dispatchPartial = (e: PostEffectPartialEvent) => {
    callbacks.onPartial?.(e);
  };
  const dispatchDone = wrapTerminal(async (e: PostEffectDoneEvent) => {
    usePostEffectRunStore
      .getState()
      .complete(e.run_id, e.annotation_count, e.summary ?? undefined);
    // 非フォーカス時のみ OS 通知 (キャッシュ短絡は即時完了なので通知しない)。
    if (!e.from_cache) {
      void notifyRunTerminalIfUnfocused(
        { effectType: meta.effectType, scopeType: meta.scopeType },
        {
          kind: "done",
          annotationCount: e.annotation_count,
          summary: e.summary ?? undefined,
        },
      );
    }
    if (callbacks.onDone) await callbacks.onDone(e);
  });
  const dispatchError = wrapTerminal(async (e: PostEffectErrorEvent) => {
    usePostEffectRunStore.getState().fail(e.run_id, e.error);
    void notifyRunTerminalIfUnfocused(
      { effectType: meta.effectType, scopeType: meta.scopeType },
      { kind: "error", error: e.error },
    );
    if (callbacks.onError) await callbacks.onError(e);
  });

  const replayOne = (b: Buffered): void => {
    switch (b.kind) {
      case "progress":
        dispatchProgress(b.e);
        break;
      case "partial":
        dispatchPartial(b.e);
        break;
      case "done":
        void dispatchDone(b.e);
        break;
      case "error":
        void dispatchError(b.e);
        break;
    }
  };

  const filtered =
    <E extends { run_id: string }>(
      toBuffered: (e: E) => Buffered,
      dispatch: (e: E) => void | Promise<void>,
    ) =>
    (e: E) => {
      if (runId === null) {
        buffered?.push(toBuffered(e));
        return;
      }
      if (e.run_id !== runId) return;
      void dispatch(e);
    };

  try {
    // Start registrations together (preserving the pre-start buffering
    // timing) but inspect every result so partial success is still cleaned up
    // when one channel fails to subscribe.
    const registrations: Array<Promise<() => void>> = [
      onPostEffectProgress(
        filtered((e) => ({ kind: "progress", e }), dispatchProgress),
      ),
    ];
    if (callbacks.onPartial) {
      registrations.push(
        onPostEffectPartial(
          filtered((e) => ({ kind: "partial", e }), dispatchPartial),
        ),
      );
    }
    registrations.push(
      onPostEffectDone(filtered((e) => ({ kind: "done", e }), dispatchDone)),
      onPostEffectError(filtered((e) => ({ kind: "error", e }), dispatchError)),
    );
    const registered = await Promise.allSettled(registrations);
    for (const result of registered) {
      if (result.status === "fulfilled") unlisteners.push(result.value);
    }
    const registrationFailure = registered.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (registrationFailure) throw registrationFailure.reason;

    await callbacks.beforeStart?.();
    const result = await starter();
    runId = result.run_id;
    const replay = (buffered ?? []).filter((b) => b.e.run_id === runId);
    buffered = null;

    // from_cache: true のときバックエンドはタスクを spawn せず、
    // 既存の completed run の id だけ返してくる。done イベントは
    // 永遠に飛んでこないので、ここで合成的に onDone を fire してやる。
    // (これがないと spinner が永久に回る)
    // 常駐トーストには cached の終端エントリとして登録する: 以前は登録
    // しない仕様で、成功トーストを持たないビュー (review / timeline /
    // meta_structure) では「押しても何も起きない」ように見えていた。
    // 全サーフェス共通のフィードバックはこの 1 箇所で担保する。
    // (合成 done → complete は runStore 側の終端上書きガードで無視される)
    if (result.from_cache) {
      usePostEffectRunStore.getState().recordCacheHit({
        runId: result.run_id,
        projectId: meta.projectId,
        effectType: meta.effectType,
        scopeType: meta.scopeType,
        scopeTargetId: meta.scopeTargetId,
        totalScenes: meta.totalScenes,
        live: meta.live,
      });
      const synthetic: PostEffectDoneEvent = {
        run_id: result.run_id,
        annotation_count: 0,
        from_cache: true,
      };
      void dispatchDone(synthetic);
      return { runId: result.run_id, cleanup };
    }

    usePostEffectRunStore.getState().begin({
      runId: result.run_id,
      projectId: meta.projectId,
      effectType: meta.effectType,
      scopeType: meta.scopeType,
      scopeTargetId: meta.scopeTargetId,
      totalScenes: meta.totalScenes,
      live: meta.live,
    });
    // 通知権限は run 開始時 = ユーザーがボタンを押した直後 (フォーカス中) に
    // 確保しておく。終端時の通知 (非フォーカス中) では権限プロンプトを出さない。
    void ensureNotificationPermission();
    // begin 後に再生する（progress が store のエントリを見つけられるように）。
    for (const b of replay) replayOne(b);
    return { runId: result.run_id, cleanup };
  } catch (e) {
    buffered = null;
    cleanup(); // 起動自体が失敗したらリスナーをリーク死しないよう解除
    throw e;
  }
}

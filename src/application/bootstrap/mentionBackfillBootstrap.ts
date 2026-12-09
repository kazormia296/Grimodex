import { useEffect } from "react";
import {
  waitForForegroundEditorInputReady,
  type EditorInputScopeKey,
} from "@/features/editor/editorInputReady";
import { isPanelWindow } from "@/features/layout/multiwindow/panelWindow";

/**
 * 本文と項目の紐づけの不足を、作品を開いて本文入力の準備が整った後に補う。
 * 主窓だけで走らせる。走査の本体は起動時の読み込みに含めない。
 * Host の行数の上限のために分けている。
 */
export function useMentionBackfillBootstrap(
  projectId: string | null,
  workspacePath: string | null,
  openRevision: number,
  scopeKey: EditorInputScopeKey,
  ready: boolean,
): void {
  useEffect(() => {
    if (isPanelWindow() || !ready || !projectId || !workspacePath) return;
    const controller = new AbortController();
    void waitForForegroundEditorInputReady({
      signal: controller.signal,
      expectedProjection: { authorities: ["workspace", "linear"], scopeKey },
    })
      .then(async () => {
        if (controller.signal.aborted) return;
        const { ensureMentionBackfillOnOpen } =
          await import("@/features/codex/mentionBackfill");
        await ensureMentionBackfillOnOpen(
          projectId,
          { path: workspacePath, openRevision },
          controller.signal,
        );
      })
      .catch(() => {
        // 走査できなかった分は、次に開いた時に補う。
      });
    return () => controller.abort();
  }, [projectId, workspacePath, openRevision, scopeKey, ready]);
}

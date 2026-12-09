import { useEffect, useState } from "react";
import {
  waitForForegroundEditorInputReady,
  type EditorInputScopeKey,
} from "@/features/editor/editorInputReady";
import { ensureSemanticIndexesOnOpen } from "@/features/semantic-search/autoIndex";
import { subscribeSemanticRetryAfterLifecycle } from "@/features/semantic-search/semanticLifecycle";
import { debugLog } from "@/lib/debugLog";

/**
 * 意味検索の索引を、作品を開いて本文入力の準備が整った後に整える。
 * Host の行数の上限（構成の検査の ratchet）のために分けている。
 * scopeKey は作業場の path と開き直しの番号、作品を含む。
 */
export function useSemanticIndexBootstrap(
  projectId: string | null,
  workspacePath: string | null,
  scopeKey: EditorInputScopeKey,
  enabled: boolean,
) {
  const [quiescenceSettledRevision, setQuiescenceSettledRevision] = useState(0);
  useEffect(
    () =>
      subscribeSemanticRetryAfterLifecycle(() => {
        setQuiescenceSettledRevision((revision) => revision + 1);
      }),
    [],
  );

  useEffect(() => {
    if (!enabled || !projectId || !workspacePath) return;
    const controller = new AbortController();
    void waitForForegroundEditorInputReady({
      signal: controller.signal,
      expectedProjection: { authorities: ["workspace", "linear"], scopeKey },
    }).then((editorReady) => {
      if (controller.signal.aborted) return;
      if (!editorReady) {
        debugLog.warn(
          "semantic-search",
          "foreground Editor readiness timed out; starting background indexing",
        );
      }
      void ensureSemanticIndexesOnOpen(projectId, workspacePath);
    });
    return () => controller.abort();
  }, [enabled, projectId, workspacePath, scopeKey, quiescenceSettledRevision]);
}

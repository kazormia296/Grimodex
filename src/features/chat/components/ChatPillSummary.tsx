import { useEffect, useMemo, useState } from "react";
import { useIsPresent } from "motion/react";
import { FALLBACK_PROJECT_ID } from "@/application/project/currentProjectAuthority";
import { listEntryIdsClosedForAi } from "@/../electron/shared/readDomain/features/codex/context/codexAiVisibility";
import { listCodexEntriesForContextByIds } from "@/features/codex/api";
import { readAiPhaseModeValue } from "@/features/codex/context/aiPhaseResolution";
import { canIncludeResolvedCodexContext } from "@/features/codex/context/resolvedCodexContext";
import { resolveCodexContextsForAi } from "@/features/codex/context/resolveCodexContextsForAi";
import { listPhasesByEntryIds } from "@/features/codex/phaseApi";
import type { TemporalAnchor } from "@/features/codex/phaseResolver";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { extractPlainText } from "@/features/codex/prosemirrorTextExtractor";
import { useProjectStore } from "@/features/project/projectStore";
import { useChatStore } from "../chatStore";
import { codexContextSummary } from "../context/types";

interface ChatPillSummaryProps {
  id: string;
  projectId: string;
  parentId?: string | null;
  pinned: boolean;
}

export function ChatPillSummary({
  id,
  projectId,
  parentId,
  pinned,
}: ChatPillSummaryProps) {
  const present = useIsPresent();
  const currentProject = useProjectStore((s) => s.currentProjectId);
  const activeProject =
    useChatStore((s) => s.activeProjectId) ??
    currentProject ??
    FALLBACK_PROJECT_ID;
  const sceneId = useChatStore((s) => s.activeSceneId);
  const latest = useChatStore(
    (s) =>
      !s.threadFocusOverride && s.chatScope === "codex" && !!s.scopeAnchorId,
  );
  const phaseRows = usePhaseStore((s) => s.phasesByEntry[id]);
  const parentPhases = usePhaseStore((s) =>
    parentId == null ? undefined : s.phasesByEntry[parentId],
  );
  const sceneTimeIndex = usePhaseStore((s) => s.sceneTimeIndex);
  const resolutionMode = usePhaseStore(readAiPhaseModeValue);
  const readable = present && projectId === activeProject;
  // 配列は変更通知にだけ使う。未ロード・部分ロードでも正本は DB。
  const owner = useMemo(() => {
    const anchor: TemporalAnchor = latest
      ? { kind: "latest" }
      : sceneId?.trim()
        ? { kind: "scene", sceneId }
        : { kind: "base" };
    return {
      anchor,
      phaseRows,
      parentPhases,
      sceneTimeIndex,
      resolutionMode,
      readable,
    };
  }, [
    latest,
    sceneId,
    phaseRows,
    parentPhases,
    sceneTimeIndex,
    resolutionMode,
    readable,
  ]);
  const [result, setResult] = useState<{
    owner: typeof owner;
    summary: string;
  }>();
  useEffect(() => {
    if (!owner.readable) return;
    let open = true;
    async function read() {
      const ids = parentId == null ? [id] : [id, parentId];
      const entries = await listCodexEntriesForContextByIds(projectId, ids);
      if (
        !open ||
        entries.length !== ids.length ||
        !ids.every((key) =>
          entries.some((e) => e.id === key && e.projectId === projectId),
        ) ||
        (parentId != null &&
          entries.find((e) => e.id === id)?.parentId !== parentId)
      )
        return;
      const phases = await listPhasesByEntryIds(ids);
      if (!open || phases.some((p) => !ids.includes(p.entryId))) return;
      const { resolvedById, phasesByEntry } = resolveCodexContextsForAi({
        ...owner,
        entries,
        phases,
      });
      const closed = listEntryIdsClosedForAi({ ...owner, phasesByEntry });
      const state = resolvedById.get(id);
      if (
        !state ||
        ids.some((key) => closed.has(key)) ||
        (parentId != null &&
          !canIncludeResolvedCodexContext(
            resolvedById.get(parentId)?.contextMode ?? "hidden",
            "explicit-pin",
          )) ||
        !canIncludeResolvedCodexContext(
          state.contextMode,
          pinned ? "explicit-pin" : "current-mention",
        )
      )
        return;
      const summary = state.summary ?? "";
      setResult({
        owner,
        summary: codexContextSummary({
          summary,
          contentFallback:
            !pinned && !summary.trim()
              ? extractPlainText(state.content)
              : undefined,
        }),
      });
    }
    void read().catch(() => {
      /* 読取失敗は空のまま。一覧の概要には戻さない。 */
    });
    return () => {
      open = false;
    };
  }, [owner, id, parentId, projectId, pinned]);
  return result?.owner === owner ? result.summary : null;
}

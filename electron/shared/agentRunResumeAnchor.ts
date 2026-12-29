export interface ResumeAnchor {
  anchorSceneId: string | null;
  checkLatest?: boolean;
}

/** 控えだけで決まらない時は会話の行を渡して再判定する。対象が重なれば決めない。 */
export function resolveResumeAnchor(
  turn: { effectiveSceneId: string | null; activeSceneId: string | null },
  session?: {
    nodeId?: unknown;
    codexAnchorId?: unknown;
    snippetAnchorId?: unknown;
  } | null,
): ResumeAnchor | null {
  if (turn.effectiveSceneId?.trim())
    return { anchorSceneId: turn.effectiveSceneId };
  if (!turn.activeSceneId?.trim()) return { anchorSceneId: null };
  if (!session) return null;
  const targets = [
    session.nodeId,
    session.codexAnchorId,
    session.snippetAnchorId,
  ].filter((id) => id != null);
  if (targets.length > 1 || targets.some((id) => typeof id !== "string"))
    return null;
  if (session.codexAnchorId != null) return { anchorSceneId: null };
  return targets.length === 0
    ? { anchorSceneId: turn.activeSceneId, checkLatest: true }
    : { anchorSceneId: turn.activeSceneId };
}

import { Sparkles } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  parseStoredChatFigure,
  type ChatFigure,
} from "@/../electron/shared/chatFigure";
import {
  getLoadedProjectId,
  subscribeCurrentProjectChange,
} from "@/application/project/currentProjectAuthority";
import { listCodexRelations } from "@/features/codex/codexRelationApi";
import { subscribeCodexRelationsChanged } from "@/features/codex/codexRelationEvents";
import { useCodexStore } from "@/features/codex/codexStore";
import { requestOpenInCodex } from "@/features/codex/multiwindow/codexSelectionRouting";
import { useCodexHighlightStore } from "@/features/editor/codexHighlightStore";
import { ChatFigureView } from "./ChatFigureView";
import { matchRegisteredRelations } from "./matchRegisteredRelations";

function useRegisteredRelations(
  projectId: string | null,
  figure: ChatFigure | null,
  entryPresence: string | undefined,
) {
  const scope = useMemo(() => ({ projectId, figure }), [projectId, figure]);
  const [matches, setMatches] = useState<{
    scope: typeof scope;
    registered: boolean[];
  } | null>(null);

  // 項目の削除・復元でも、そこにつながる線を照合し直す。
  useEffect(() => {
    const { projectId, figure } = scope;
    if (!figure?.edges.length || !projectId) return;
    let generation = 0;
    const refresh = async () => {
      const current = ++generation;
      try {
        const rows = await listCodexRelations(projectId);
        if (current !== generation) return;
        setMatches({
          scope,
          registered: matchRegisteredRelations(figure, rows),
        });
      } catch {
        if (current === generation) setMatches(null);
      }
    };
    void refresh();
    const unsubscribe = subscribeCodexRelationsChanged(projectId, refresh);
    return () => {
      generation++;
      unsubscribe();
    };
  }, [scope, entryPresence]);

  return matches?.scope === scope ? matches.registered : null;
}

interface ChatFigureCardProps {
  figure: unknown;
}

export default function ChatFigureCard({
  figure: stored,
}: ChatFigureCardProps) {
  const { t } = useTranslation();
  const figure = useMemo(() => parseStoredChatFigure(stored), [stored]);
  const projectId = useSyncExternalStore(
    subscribeCurrentProjectChange,
    getLoadedProjectId,
  );
  const ready = useCodexStore(
    (s) => projectId !== null && s.completionTargetsProjectId === projectId,
  );
  const targets = useCodexStore((s) => s.completionTargets);
  const colors = useCodexHighlightStore((s) => s.typeColorMap);
  const entries = useMemo(() => {
    const result = new Map<string, { name: string; color: string }>();
    if (!figure) return result;
    const ids = new Set(figure.nodes.map((node) => node.codexId));
    for (const { id, name, type } of targets) {
      if (ids.has(id))
        result.set(id, { name, color: colors[type]?.fg ?? "currentColor" });
    }
    return result;
  }, [figure, targets, colors]);
  const entryPresence = figure?.nodes
    .map(({ codexId }) => codexId !== null && entries.has(codexId))
    .join();
  const registered = useRegisteredRelations(projectId, figure, entryPresence);
  if (!figure) return null;

  return (
    <div className="space-y-2 rounded-lg border border-border bg-background p-2">
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <Sparkles className="h-3 w-3" aria-hidden />
        {t("chat.userQuestion.aiGenerated")}
      </div>
      <ChatFigureView
        figure={figure}
        entries={ready ? entries : null}
        registered={registered}
        onOpenEntry={(id) => void requestOpenInCodex(id).catch(() => undefined)}
      />
      {figure.note && (
        <p className="text-xs text-muted-foreground">{figure.note}</p>
      )}
    </div>
  );
}

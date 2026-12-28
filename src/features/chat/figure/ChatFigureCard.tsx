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

function useRegisteredRelations(figure: ChatFigure | null, entryCount: number) {
  const projectId = useSyncExternalStore(
    subscribeCurrentProjectChange,
    getLoadedProjectId,
  );
  const [matches, setMatches] = useState<{
    projectId: string;
    figure: ChatFigure;
    registered: boolean[];
  } | null>(null);

  // 項目の削除・復元でも、そこにつながる線を照合し直す。
  useEffect(() => {
    if (!figure?.edges.length || !projectId) return;
    let generation = 0;
    const refresh = async () => {
      const current = ++generation;
      setMatches(null);
      try {
        const rows = await listCodexRelations(projectId);
        if (current !== generation) return;
        setMatches({
          projectId,
          figure,
          registered: matchRegisteredRelations(figure, rows),
        });
      } catch {
        // 照合できない間は図と一覧のどちらにも分類を出さない。
      }
    };
    void refresh();
    const unsubscribe = subscribeCodexRelationsChanged(projectId, refresh);
    return () => {
      generation++;
      unsubscribe();
    };
  }, [figure, projectId, entryCount]);

  return matches?.projectId === projectId && matches.figure === figure
    ? matches.registered
    : null;
}

interface ChatFigureCardProps {
  figure: unknown;
}

export default function ChatFigureCard({
  figure: stored,
}: ChatFigureCardProps) {
  const { t } = useTranslation();
  const figure = useMemo(() => parseStoredChatFigure(stored), [stored]);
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
  const registered = useRegisteredRelations(figure, entries.size);
  if (!figure) return null;

  return (
    <div className="space-y-2 rounded-lg border border-border bg-background p-2">
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <Sparkles className="h-3 w-3" aria-hidden />
        {t("chat.userQuestion.aiGenerated")}
      </div>
      <ChatFigureView
        figure={figure}
        entries={entries}
        registered={registered}
        onOpenEntry={(id) => void requestOpenInCodex(id).catch(() => undefined)}
      />
      {figure.note && (
        <p className="text-xs text-muted-foreground">{figure.note}</p>
      )}
    </div>
  );
}

import { useCallback, useState } from "react";
import type { UnplacedBeat } from "@/features/editor/beat/unplacedBeatsStore";
import { ChevronDown, ChevronRight, Pin, Plus, Sparkles } from "lucide-react";
import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
import { useDroppable } from "@dnd-kit/core";
import {
  SortableContext,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { UnplacedBeatItem } from "@/features/editor/UnplacedBeatItem";
import { PlacedBeatList } from "@/features/editor/PlacedBeatList";
import { generateBeatsFromSynopsis } from "@/features/editor/beat/generateBeatsFromSynopsis";
import { useAiGate } from "@/features/ai-policy/useAiGate";
import {
  isUnplacedBeatLoading,
  useUnplacedBeatLoading,
} from "./beat/unplacedBeatLoad";
import { isSceneDisplayedInBothGroups } from "./inlineAi/editorDocumentRegistry";
import { isUnplacedBeatEditingLocked } from "./inlineAi/inlineAiPeerGuard";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { useTabStore } from "./tabStore";
import { useTranslation } from "react-i18next";
import type { CodexMentionPopupState } from "@/features/codex/CodexMentionExtension";

interface BeatsHeaderProps {
  sceneId: string;
  paneLoading?: boolean;
  editor: Editor | null;
  setMentionPopup: (state: CodexMentionPopupState | null) => void;
}

function countPlacedBeats(editor: Editor | null): number {
  if (!editor) return 0;
  let count = 0;
  editor.state.doc.descendants((node) => {
    if (node.type.name === "sceneBeat") {
      count++;
      return false;
    }
    return true;
  });
  return count;
}

// 安定した空配列の参照（Zustand selector が毎回 [] を生成すると無限 re-render になる）
const EMPTY_BEATS: UnplacedBeat[] = [];

export function BeatsHeader({
  sceneId,
  paneLoading,
  editor,
  setMentionPopup,
}: BeatsHeaderProps) {
  const { t } = useTranslation();
  const beats = useUnplacedBeatsStore(
    (s) => s.sceneBeats[sceneId] ?? EMPTY_BEATS,
  );
  const addBeat = useUnplacedBeatsStore((s) => s.addBeat);
  const split = useTabStore((s) => isSceneDisplayedInBothGroups(sceneId, s));
  const locked = useInlineAiStore(
    (s) => split && isUnplacedBeatEditingLocked(sceneId, s),
  );

  const loading = useUnplacedBeatLoading(sceneId);
  const placedCount = countPlacedBeats(editor);

  const synopsis = useTreeStore(
    (s) => s.nodes.find((n) => n.id === sceneId)?.synopsis ?? "",
  );
  const hasSynopsis = synopsis.trim().length > 0;
  // ビートの生成は本文の提案（bodyWrite）。オフなら入口を隠す（実行側でも止める）。
  const bodyWriteGate = useAiGate("bodyWrite");

  const { setNodeRef: setUnplacedDropRef, isOver: isOverUnplaced } =
    useDroppable({ id: "unplaced-drop-zone", disabled: locked || loading });

  const [collapsed, setCollapsed] = useState(false);
  const [generating, setGenerating] = useState<string[]>([]);
  const isGenerating = generating.includes(sceneId);

  const handleAddBeat = useCallback(() => {
    if (isUnplacedBeatLoading(sceneId)) return;
    addBeat(sceneId, {
      id: crypto.randomUUID(),
      beatType: "free",
      pov: null,
      collapsed: false,
      content: [],
    });
    if (collapsed) setCollapsed(false);
  }, [addBeat, sceneId, collapsed]);

  const handleGenerateFromSynopsis = useCallback(() => {
    if (isUnplacedBeatLoading(sceneId)) return;
    setGenerating((ids) => [...ids, sceneId]);
    const done = () => setGenerating((ids) => ids.filter((i) => i !== sceneId));
    if (collapsed) setCollapsed(false);
    const generation = generateBeatsFromSynopsis(sceneId, {
      onError: (msg) => {
        toast.error(msg);
      },
    });
    generation.finally(done).catch(console.error);
  }, [sceneId, collapsed]);

  const badge = [
    beats.length > 0
      ? t("editor.beat.panel.unplacedBadge", { count: beats.length })
      : null,
    placedCount > 0
      ? t("editor.beat.panel.placedBadge", { count: placedCount })
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      className="flex-shrink-0 border-b border-border bg-muted/30"
      data-testid="beats-header"
    >
      <div className="flex items-center gap-1 px-3 py-1.5">
        <button
          type="button"
          data-testid="beats-header-toggle"
          onClick={() => setCollapsed((v) => !v)}
          className="flex flex-1 items-center gap-1 text-left"
        >
          {collapsed ? (
            <ChevronRight className="h-3 w-3 text-muted-foreground" />
          ) : (
            <ChevronDown className="h-3 w-3 text-muted-foreground" />
          )}
          <span className="text-[11px] font-medium text-muted-foreground">
            {t("editor.beat.panel.title")}
          </span>
          {badge && (
            <span
              data-testid="beats-count-badge"
              className="text-[10px] text-muted-foreground/70"
            >
              {badge}
            </span>
          )}
        </button>
        {hasSynopsis && bodyWriteGate.presentation !== "hidden" && (
          <button
            type="button"
            data-testid="beats-generate-from-synopsis"
            onClick={handleGenerateFromSynopsis}
            disabled={isGenerating || locked || loading}
            title={t("editor.beat.generateFromSynopsis")}
            className="rounded p-0.5 hover:bg-muted disabled:opacity-50"
          >
            <Sparkles className="h-3 w-3 text-muted-foreground" />
          </button>
        )}
        <button
          type="button"
          data-testid="beats-add-button"
          onClick={handleAddBeat}
          disabled={locked || loading}
          title={t("editor.beat.panel.addBeat")}
          className="rounded p-0.5 hover:bg-muted"
        >
          <Plus className="h-3 w-3 text-muted-foreground" />
        </button>
      </div>

      {locked && (
        <p role="status" className="px-3 pb-1 text-xs text-muted-foreground">
          {t("inlineAi.unplacedBeatsLocked")}
        </p>
      )}
      {!collapsed && (
        <div className="px-2 pb-2">
          {isGenerating && (
            <p className="mb-1 text-[10px] italic text-muted-foreground/70">
              {t("editor.beat.generatingFromSynopsis")}
            </p>
          )}
          <div
            ref={setUnplacedDropRef}
            data-testid="beats-unplaced-drop-zone"
            className={`mb-1 rounded transition-colors ${isOverUnplaced ? "bg-accent/30 ring-1 ring-accent" : ""}`}
          >
            {beats.length > 0 ? (
              <>
                <p className="mb-0.5 flex items-center gap-1 text-[10px] font-medium text-muted-foreground">
                  <Pin className="h-2.5 w-2.5 shrink-0" aria-hidden />
                  {t("editor.beat.panel.unplacedHeading")}
                </p>
                <SortableContext
                  items={beats.map((b) => b.id)}
                  strategy={verticalListSortingStrategy}
                >
                  <ul data-testid="beats-unplaced-list" className="space-y-0.5">
                    {beats.map((beat) => (
                      <li key={beat.id}>
                        <UnplacedBeatItem
                          sceneId={sceneId}
                          beat={beat}
                          mainEditor={editor}
                          setMentionPopup={setMentionPopup}
                          locked={locked}
                          paneLoading={paneLoading}
                        />
                      </li>
                    ))}
                  </ul>
                </SortableContext>
              </>
            ) : (
              <p
                className={`py-1 text-[10px] italic text-muted-foreground/60 ${isOverUnplaced ? "text-accent-foreground/70" : ""}`}
              >
                {t("editor.beat.panel.dropToUnplace")}
              </p>
            )}
          </div>

          {beats.length === 0 && placedCount === 0 && (
            <p className="text-[10px] text-muted-foreground/60 italic">
              {t("editor.beat.panel.emptyState")}
            </p>
          )}

          <PlacedBeatList editor={editor} />
        </div>
      )}
    </div>
  );
}

import {
  startTransition,
  useCallback,
  useEffect,
  useOptimistic,
  useState,
} from "react";
import { beginNoteExclusion } from "./inlineAi/inlineAiPhaseBody";
import { useTranslation } from "react-i18next";
import type { CodexContextMode } from "@/db/schema";
import { ContextModeSelector } from "@/features/codex/components/ContextModeSelector";
import { AliasesField } from "@/features/codex/components/AliasesField";
import { ExcludedAliasesField } from "@/features/codex/components/ExcludedAliasesField";
import { useTreeStore } from "@/features/tree/treeStore";

interface NoteContextControlsProps {
  nodeId: string;
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr)
      ? arr.filter((v): v is string => typeof v === "string")
      : [];
  } catch {
    return [];
  }
}

export function NoteContextControls({ nodeId }: NoteContextControlsProps) {
  return <NoteContextFields key={nodeId} nodeId={nodeId} />;
}

function NoteContextFields({ nodeId }: NoteContextControlsProps) {
  const { t } = useTranslation();
  const node = useTreeStore((s) => s.nodes.find((n) => n.id === nodeId));
  const patchNode = useTreeStore((s) => s.patchNode);
  const [contextMode, setContextMode] = useOptimistic<CodexContextMode>(
    (node?.contextMode as CodexContextMode) ?? "mentioned",
  );
  const [aliases, setAliases] = useState<string[]>([]);
  const [excludedAliases, setExcludedAliases] = useState<string[]>([]);

  useEffect(() => {
    if (!node) return;
    setAliases(parseJsonArray(node.aliases));
    setExcludedAliases(parseJsonArray(node.excludedAliases));
  }, [node]);

  const persist = useCallback(
    async (patch: {
      contextMode?: CodexContextMode;
      aliases?: string[];
      excludedAliases?: string[];
    }) => {
      await patchNode(nodeId, {
        ...(patch.contextMode !== undefined && {
          contextMode: patch.contextMode,
        }),
        ...(patch.aliases !== undefined && {
          aliases: JSON.stringify(patch.aliases),
        }),
        ...(patch.excludedAliases !== undefined && {
          excludedAliases: JSON.stringify(patch.excludedAliases),
        }),
      });
    },
    [nodeId, patchNode],
  );

  if (!node || node.nodeType !== "note") return null;

  return (
    <div className="border-b border-amber-500/20 bg-amber-500/5 px-3 py-2">
      <p className="mb-2 text-xs font-medium text-amber-700 dark:text-amber-300">
        {t("editor.noteContext.title")}
      </p>
      <div className="grid gap-2 sm:grid-cols-3">
        <ContextModeSelector
          value={contextMode}
          onChange={(mode) => {
            const finish =
              mode === "hidden" ? beginNoteExclusion(nodeId) : null;
            startTransition(async () => {
              setContextMode(mode);
              try {
                await persist({ contextMode: mode });
              } catch {
                // 表示は保存済みの設定に戻す。
              } finally {
                finish?.();
              }
            });
          }}
        />
        <AliasesField
          label={t("codex.aliasesLabel")}
          aliases={aliases}
          onChange={(next) => {
            setAliases(next);
            void persist({ aliases: next });
          }}
        />
        <ExcludedAliasesField
          excludedAliases={excludedAliases}
          onChange={(next) => {
            setExcludedAliases(next);
            void persist({ excludedAliases: next });
          }}
        />
      </div>
    </div>
  );
}

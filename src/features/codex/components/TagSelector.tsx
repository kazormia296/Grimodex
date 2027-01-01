import { d2aFailureText } from "@/lib/d2aFailureText";
import { isIpcLifecycleCancellation } from "@/lib/tauri";
import { Check } from "lucide-react";
import { useState, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { TagPill } from "./TagPill";
import {
  listCodexTags,
  createCodexTag,
  deleteCodexTag,
  isCodexTagAttached,
} from "../tagApi";
import type { CodexTag } from "../tagApi";
import {
  applyEntityTagChange,
  listEntityTags,
  type AppliedEntityTagChange,
  type EntityTagChange,
  type TaggedEntityKind,
} from "../entityTagChanges";
import { aiUpdateReplayVersions } from "../historyVersionLink";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { getCurrentProjectId } from "@/features/project/projectStore";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";

/**
 * `version` は Codex の書込みが進めた版。再読失敗時も版だけは渡す。
 * `saved` が true の時だけ、`tags` は保存後に DB から読んだ集合。
 */
export type TagsChangeHandler = (
  tags: CodexTag[],
  meta?: { saved: boolean; version?: number },
) => void;

const PRESET_COLORS = [
  "#534AB7",
  "#0F6E56",
  "#BA7517",
  "#993C1D",
  "#888888",
  "#C53030",
];

interface TagSelectorProps {
  /** 保存先の種類（`entryType` は絞り込み用の型名で、保存先ではない）。 */
  entityKind: TaggedEntityKind;
  entryId: string;
  entryType: string;
  projectId?: string;
  selectedTags: CodexTag[];
  onTagsChange: TagsChangeHandler;
  /** 直接表示するタグの最大数。超えた分は +N ボタンに折りたたむ */
  maxVisible?: number;
}

export function TagSelector({
  entityKind,
  entryId,
  entryType,
  projectId = getCurrentProjectId(),
  selectedTags,
  onTagsChange,
  maxVisible,
}: TagSelectorProps) {
  const { t } = useTranslation();
  const [allTags, setAllTags] = useState<CodexTag[]>([]);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState(PRESET_COLORS[0]);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const overflowRef = useRef<HTMLDivElement>(null);

  const visibleTags =
    maxVisible !== undefined ? selectedTags.slice(0, maxVisible) : selectedTags;
  const hiddenTags =
    maxVisible !== undefined ? selectedTags.slice(maxVisible) : [];

  useEffect(() => {
    listCodexTags(projectId).then(setAllTags);
  }, [projectId]);

  // Close dropdown on outside click
  useEffect(() => {
    if (!dropdownOpen) return;
    const handler = (e: MouseEvent) => {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(e.target as Node)
      ) {
        setDropdownOpen(false);
        setShowCreate(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [dropdownOpen]);

  // Close overflow dropdown on outside click
  useEffect(() => {
    if (!overflowOpen) return;
    const handler = (e: MouseEvent) => {
      if (
        overflowRef.current &&
        !overflowRef.current.contains(e.target as Node)
      ) {
        setOverflowOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [overflowOpen]);

  const filteredTags = allTags.filter((tag) => {
    if (!tag.typeFilter) return true;
    try {
      const types: string[] = JSON.parse(tag.typeFilter);
      return types.includes(entryType);
    } catch {
      return true;
    }
  });

  const selectedIds = new Set(selectedTags.map((t) => t.id));

  const applyChange = (id: string, change: EntityTagChange) =>
    applyEntityTagChange(entityKind, id, change, (version, tags) => {
      onTagsChange(tags ?? selectedTags, { saved: tags !== null, version });
    });

  // 途中で別の書込みがあったら、前後の履歴をその版につながない。
  const tagHistory = (applied: AppliedEntityTagChange) => {
    const versions =
      applied.version === undefined
        ? undefined
        : aiUpdateReplayVersions(projectId, entryId, {
            before: applied.version - 1,
            after: applied.version,
          });
    return async (direction: "undo" | "redo", change: EntityTagChange) => {
      const result = await applyChange(entryId, change);
      if (
        result.version !== undefined &&
        versions?.before(direction) === result.version - 1
      ) {
        versions.settle(direction, result.version);
      }
      return result;
    };
  };

  /** 保存に失敗した時の表示。先回りの一覧ではなく、DB の今の集合へ戻す。 */
  const showSaved = async (fallback: CodexTag[]) => {
    const saved = await listEntityTags(entityKind, entryId).catch(
      () => fallback,
    );
    onTagsChange(saved, { saved: false });
  };

  /** 読み直せなかった時は、先回りの表示のままにして、続きの保存もしない。 */
  const showApplied = (result: AppliedEntityTagChange) => {
    if (!result.tags || result.version !== undefined) return;
    onTagsChange(result.tags, {
      saved: result.added.length + result.removed.length > 0,
    });
  };

  /**
   * Undo／Redo は、直前に実際に当てはめた分だけを逆にする。途中で他所がタグを
   * 変えて何も当てはまらなかった時は、次の再生も何もしない（他所の分を外さない）。
   */
  const pushTagAssociation = (
    applied: AppliedEntityTagChange,
    label: string,
  ) => {
    if (useGlobalHistoryStore.getState().isReplaying) return;
    const applyHistory = tagHistory(applied);
    let next: EntityTagChange = {
      add: applied.removed,
      remove: applied.added,
    };
    const replay = async (direction: "undo" | "redo") => {
      const result = await applyHistory(direction, next);
      next = { add: result.removed, remove: result.added };
      showApplied(result);
    };
    useGlobalHistoryStore.getState().push({
      kind: "tags",
      label,
      undo: () => replay("undo"),
      redo: () => replay("redo"),
    });
  };

  const changeTags = async (
    change: EntityTagChange,
    optimistic: CodexTag[],
    label: string,
  ) => {
    // 作品の切替をまたいだ続きは、画面と全体の履歴に入れない（DB の行は残す）。
    // 書き先（applyEntityTagChange）と同じく、呼んだ時点の作品を捕まえる。
    const authority = captureMutationAuthority(
      getCurrentProjectId(),
      getCurrentProjectId,
    );
    const before = selectedTags;
    onTagsChange(optimistic, { saved: false });
    let applied: AppliedEntityTagChange;
    try {
      applied = await applyChange(entryId, change);
    } catch (err) {
      // 切替後は画面を戻さず、失敗の通知だけを出す。
      if (isCurrentMutationAuthority(authority)) await showSaved(before);
      toast.error(t("codex.tag.saveFailed"), {
        description: d2aFailureText(err, String(err)),
      });
      return;
    }
    if (!isCurrentMutationAuthority(authority)) return;
    showApplied(applied);
    if (applied.added.length + applied.removed.length > 0) {
      pushTagAssociation(applied, label);
    }
  };

  const handleToggle = async (tag: CodexTag) => {
    if (selectedIds.has(tag.id)) {
      await handleRemove(tag.id, t("codex.tag.historyToggle"));
      return;
    }
    await changeTags(
      { add: [tag.id] },
      [...selectedTags, tag],
      t("codex.tag.historyToggle"),
    );
  };

  const handleRemove = async (
    tagId: string,
    label = t("codex.tag.historyRemove"),
  ) => {
    await changeTags(
      { remove: [tagId] },
      selectedTags.filter((t) => t.id !== tagId),
      label,
    );
  };

  const handleCreate = async () => {
    if (!newName.trim()) return;
    // 作品の切替をまたいだ続きは、一覧と全体の履歴に入れない（DB の行は残す）。
    const authority = captureMutationAuthority(projectId, getCurrentProjectId);
    const isCurrent = () => isCurrentMutationAuthority(authority);
    const id = crypto.randomUUID();
    let tag: CodexTag;
    try {
      tag = await createCodexTag({
        id,
        projectId,
        name: newName.trim(),
        color: newColor,
      });
    } catch (err) {
      // 切替をまたいで読み直しが取り消されたときは、行は元の作品に残っているので失敗として通知しない。
      if (!isCurrent() && isIpcLifecycleCancellation(err)) return;
      toast.error(t("codex.tag.createFailed"), {
        description: d2aFailureText(err, String(err)),
      });
      return;
    }
    // 切替後の関連付けは切替先の作品を書き先にするので、ここで止める。
    if (!isCurrent()) return;
    setAllTags((prev) => [...prev, tag]);
    const before = selectedTags;
    onTagsChange([...selectedTags, tag], { saved: false });
    let applied: AppliedEntityTagChange;
    try {
      applied = await applyChange(entryId, { add: [tag.id] });
    } catch (err) {
      // Tag is created (DB row exists, allTags includes it). Roll back the
      // optimistic association only and skip the history push — the tag
      // creation itself is a valid standalone outcome.
      const current = isCurrent();
      if (current) await showSaved(before);
      toast.error(t("codex.tag.linkFailed"), {
        description: d2aFailureText(err, String(err)),
      });
      if (!current) return;
      setNewName("");
      setNewColor(PRESET_COLORS[0]);
      setShowCreate(false);
      return;
    }
    if (!isCurrent()) return;
    showApplied(applied);
    setNewName("");
    setNewColor(PRESET_COLORS[0]);
    setShowCreate(false);

    // Atomic: tag definition creation + association in one history entry.
    // Undo removes the association, and the definition too unless it has
    // since been attached elsewhere.
    if (!useGlobalHistoryStore.getState().isReplaying) {
      const applyHistory = tagHistory(applied);
      const cap = {
        tag: { ...tag },
        // この段がこの項目に付けた時だけ、取り消しで外す。
        attached: applied.added.includes(tag.id),
      };
      useGlobalHistoryStore.getState().push({
        kind: "tags",
        label: t("codex.tag.historyCreate"),
        async undo() {
          const result = await applyHistory("undo", {
            remove: cap.attached ? [cap.tag.id] : [],
          });
          // 後から別の項目や断片にも付いていれば、定義は残す。
          if (!(await isCodexTagAttached(cap.tag.id))) {
            await deleteCodexTag(cap.tag.id);
            if (!isCurrent()) return;
            setAllTags((prev) => prev.filter((t) => t.id !== cap.tag.id));
          }
          if (isCurrent()) showApplied(result);
        },
        async redo() {
          const defined = await listCodexTags(cap.tag.projectId);
          if (!defined.some((t) => t.id === cap.tag.id)) {
            await createCodexTag({
              id: cap.tag.id,
              projectId: cap.tag.projectId,
              name: cap.tag.name,
              color: cap.tag.color ?? undefined,
              typeFilter: cap.tag.typeFilter
                ? JSON.parse(cap.tag.typeFilter)
                : undefined,
            });
            if (!isCurrent()) return;
            setAllTags((prev) => [...prev, cap.tag]);
          }
          if (!isCurrent()) return;
          const redone = await applyHistory("redo", { add: [cap.tag.id] });
          cap.attached = redone.added.includes(cap.tag.id);
          if (isCurrent()) showApplied(redone);
        },
      });
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-1">
      {visibleTags.map((tag) => (
        <TagPill
          key={tag.id}
          name={tag.name}
          color={tag.color}
          onRemove={() => handleRemove(tag.id)}
          size="sm"
        />
      ))}

      {hiddenTags.length > 0 && (
        <div className="relative" ref={overflowRef}>
          <button
            type="button"
            data-testid="tag-overflow-button"
            onClick={() => setOverflowOpen((v) => !v)}
            className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-muted/80"
          >
            +{hiddenTags.length}
          </button>
          {overflowOpen && (
            <div
              data-testid="tag-overflow-dropdown"
              className="absolute left-0 top-full z-50 mt-1 min-w-[140px] rounded-md border border-border bg-popover p-1 shadow-md"
            >
              {hiddenTags.map((tag) => (
                <div key={tag.id} className="py-0.5">
                  <TagPill
                    name={tag.name}
                    color={tag.color}
                    onRemove={() => handleRemove(tag.id)}
                    size="sm"
                  />
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="relative" ref={dropdownRef}>
        <button
          type="button"
          onClick={() => {
            setDropdownOpen((v) => !v);
            setShowCreate(false);
          }}
          className="rounded-full border border-dashed border-muted-foreground/40 px-1.5 py-0.5 text-[10px] text-muted-foreground hover:border-muted-foreground/70"
        >
          {t("codex.tagSelector.addTag")}
        </button>

        {dropdownOpen && (
          <div className="absolute left-0 top-full z-50 mt-1 min-w-[160px] rounded-md border border-border bg-popover shadow-md">
            <div className="max-h-48 overflow-y-auto p-1">
              {filteredTags.length === 0 && !showCreate && (
                <p className="px-2 py-1 text-[10px] text-muted-foreground">
                  {t("codex.tagSelector.noTags")}
                </p>
              )}
              {filteredTags.map((tag) => (
                <button
                  key={tag.id}
                  type="button"
                  onClick={() => handleToggle(tag)}
                  className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-xs hover:bg-accent"
                >
                  <span
                    className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
                    style={{ backgroundColor: tag.color ?? "#888888" }}
                  />
                  <span className="flex-1 truncate">{tag.name}</span>
                  {selectedIds.has(tag.id) && (
                    <Check
                      className="h-3 w-3 shrink-0 text-primary"
                      strokeWidth={3}
                      aria-hidden
                    />
                  )}
                </button>
              ))}
            </div>

            <div className="border-t border-border p-1">
              {!showCreate ? (
                <button
                  type="button"
                  onClick={() => setShowCreate(true)}
                  className="w-full rounded px-2 py-1 text-left text-xs text-muted-foreground hover:bg-accent"
                >
                  {t("codex.tagSelector.createNew")}
                </button>
              ) : (
                <div className="space-y-1 p-1">
                  <input
                    type="text"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder={t("codex.tagSelector.tagNamePlaceholder")}
                    // eslint-disable-next-line jsx-a11y/no-autofocus
                    autoFocus
                    className="w-full rounded border border-input bg-background px-1.5 py-0.5 text-xs"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleCreate();
                      if (e.key === "Escape") setShowCreate(false);
                    }}
                  />
                  <div className="flex flex-wrap gap-1">
                    {PRESET_COLORS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        onClick={() => setNewColor(c)}
                        className="h-4 w-4 rounded-full border-2"
                        style={{
                          backgroundColor: c,
                          borderColor: newColor === c ? "white" : "transparent",
                        }}
                        aria-label={c}
                      />
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={handleCreate}
                    className="w-full rounded bg-primary px-1.5 py-0.5 text-[10px] text-primary-foreground hover:bg-primary/90"
                  >
                    {t("common.create")}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

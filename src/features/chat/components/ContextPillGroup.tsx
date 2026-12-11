import {
  useState,
  useRef,
  useEffect,
  useCallback,
  type MouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { X, Sparkles, Spotlight, Undo2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { CodexEntry } from "@/features/codex/api";
import type { PinnedCodexEntryWithData } from "../chatApi";
import type { ResolvedCodexColor } from "@/lib/resolveCodexColors";
import { CodexEntryPopoverContent } from "@/features/codex/components/CodexEntryPopoverContent";
import type { CodexPillEntry } from "@/features/codex/components/CodexPill";
import { requestOpenInCodex } from "@/features/codex/multiwindow/codexSelectionRouting";
import { getTypeLabel } from "@/features/chat/utils/typeLabels";

interface ContextPillGroupProps {
  type: string;
  label: string;
  /** ピン済みエントリ（先頭に表示） */
  pinnedEntries: PinnedCodexEntryWithData[];
  resolvedSummaryFor?: (id: string) => ReactNode;
  /** autoエントリ（後ろに表示、Pinボタン）。M10: icon なし projection 行も可 */
  autoEntries: CodexPillEntry[];
  /** via表示の子エントリ（pinned の後、auto の前に表示） */
  viaEntries?: { child: CodexEntry; parentName: string }[];
  /** auto エントリのうち ✨ Spotlight 候補としてマークする ID 集合 */
  spotlightCandidateIds?: ReadonlySet<string>;
  /** 手動ピンをautoに戻す */
  onReturnToAuto: (entryId: string) => void;
  /** コンテキストから完全除去 */
  onRemove: (entryId: string) => void;
  /** autoエントリをコンテキストから即時除去 */
  onRemoveAuto: (entryId: string) => void;
  onPin: (entryId: string) => Promise<void>;
  /** via子エントリを一時的に非表示にする */
  onDismissVia?: (childId: string) => void;
  /** Session/message transitions and streaming freeze context mutations. */
  actionsDisabled?: boolean;
  resolvedColor?: ResolvedCodexColor;
}

export function ContextPillGroup({
  label,
  pinnedEntries,
  resolvedSummaryFor,
  autoEntries,
  viaEntries = [],
  spotlightCandidateIds,
  onReturnToAuto,
  onRemove,
  onRemoveAuto,
  onPin,
  onDismissVia,
  actionsDisabled = false,
  resolvedColor,
}: ContextPillGroupProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [dropdownPos, setDropdownPos] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const pinnedCount = pinnedEntries.length;
  const totalCount =
    pinnedEntries.length + autoEntries.length + viaEntries.length;
  const pillStyle = resolvedColor
    ? { backgroundColor: resolvedColor.hl, color: resolvedColor.fg }
    : undefined;

  // Codex エントリ hover ポップオーバー
  const [hover, setHover] = useState<{ id: string; rect: DOMRect } | null>(
    null,
  );
  const hoveredEntry =
    hover &&
    (pinnedEntries.find((entry) => entry.id === hover.id) ??
      autoEntries.find((entry) => entry.id === hover.id) ??
      viaEntries.find(({ child }) => child.id === hover.id)?.child);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, []);

  // ドロップダウンを閉じたらポップオーバーも閉じる
  useEffect(() => {
    if (!open) setHover(null);
  }, [open]);

  const handleEntryMouseEnter = useCallback(
    (entry: CodexPillEntry, e: MouseEvent<HTMLElement>) => {
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      setHover({ id: entry.id, rect });
    },
    [],
  );

  const handleEntryMouseLeave = useCallback(() => {
    hideTimerRef.current = setTimeout(() => {
      setHover(null);
    }, 200);
  }, []);

  function handleOpenInCodex(entryId: string) {
    setHover(null);
    void requestOpenInCodex(entryId);
  }

  function handleToggle() {
    if (!open && wrapperRef.current) {
      const rect = wrapperRef.current.getBoundingClientRect();
      setDropdownPos({ top: rect.bottom + 4, left: rect.left });
    }
    setOpen((v) => !v);
  }

  // クリック外で閉じる（ポータル内クリックは除外）
  useEffect(() => {
    if (!open) return;
    function handleMouseDown(e: globalThis.MouseEvent) {
      const target = e.target as Node;
      if (
        !wrapperRef.current?.contains(target) &&
        !dropdownRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  return (
    <div ref={wrapperRef} className="inline-flex">
      {/* グループヘッダーピル */}
      <button
        type="button"
        onClick={handleToggle}
        aria-label={t("chat.context.group", { label })}
        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs bg-accent"
        style={pillStyle}
      >
        <span>{label}</span>
        <span>{open ? "▴" : "▾"}</span>
        <span>
          ({pinnedCount}/{totalCount})
        </span>
      </button>

      {/* ポップオーバー: portal でレンダリングして他パネルの上に表示 */}
      {open &&
        dropdownPos &&
        createPortal(
          <div
            ref={dropdownRef}
            data-testid="group-popup"
            className="fixed z-[100] w-52 rounded-md border border-border bg-popover py-1 shadow-md"
            style={{ top: dropdownPos.top, left: dropdownPos.left }}
          >
            <div className="max-h-64 overflow-y-auto">
              {pinnedEntries.map((entry) => {
                const isManual = entry.pinSource === "manual";
                return (
                  <div
                    key={entry.id}
                    className="flex w-full items-center justify-between gap-2 px-2 py-0.5 text-xs hover:bg-accent/50"
                    onMouseEnter={(e) => handleEntryMouseEnter(entry, e)}
                    onMouseLeave={handleEntryMouseLeave}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleOpenInCodex(entry.id);
                      }}
                      aria-label={entry.name}
                      className="truncate text-left font-medium"
                      style={pillStyle ? { color: pillStyle.color } : undefined}
                    >
                      {entry.name}
                    </button>
                    <div className="flex shrink-0 items-center gap-0.5">
                      {isManual && (
                        <button
                          type="button"
                          onClick={() => onReturnToAuto(entry.id)}
                          disabled={actionsDisabled}
                          className="hover:text-foreground text-muted-foreground/70 disabled:cursor-not-allowed disabled:opacity-50"
                          aria-label={t("chat.context.returnToAuto", {
                            name: entry.name,
                          })}
                        >
                          <Undo2 className="h-3 w-3" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onRemove(entry.id)}
                        disabled={actionsDisabled}
                        className="hover:text-destructive text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50"
                        aria-label={t("chat.context.unpinEntry", {
                          name: entry.name,
                        })}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
              {viaEntries.map(({ child, parentName }) => (
                <div
                  key={child.id}
                  className="flex w-full items-center justify-between gap-2 px-2 py-0.5 text-xs hover:bg-accent/50"
                  onMouseEnter={(e) => handleEntryMouseEnter(child, e)}
                  onMouseLeave={handleEntryMouseLeave}
                >
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleOpenInCodex(child.id);
                    }}
                    aria-label={child.name}
                    className="truncate text-left"
                    style={pillStyle ? { color: pillStyle.color } : undefined}
                  >
                    {child.name}
                    <span className="ml-1 text-muted-foreground/70">
                      {t("chat.context.via", { name: parentName })}
                    </span>
                  </button>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => onPin(child.id)}
                      disabled={actionsDisabled}
                      className="hover:text-foreground text-muted-foreground/70 disabled:cursor-not-allowed disabled:opacity-50"
                      aria-label={t("chat.context.pinEntry", {
                        name: child.name,
                      })}
                    >
                      <Spotlight className="h-3 w-3" />
                    </button>
                    {onDismissVia && (
                      <button
                        type="button"
                        onClick={() => onDismissVia(child.id)}
                        disabled={actionsDisabled}
                        className="hover:text-destructive text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50"
                        aria-label={t("chat.context.unpinEntry", {
                          name: child.name,
                        })}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
              {autoEntries.map((entry) => {
                const isCandidate =
                  spotlightCandidateIds?.has(entry.id) ?? false;
                return (
                  <div
                    key={entry.id}
                    className="flex w-full items-center justify-between gap-2 px-2 py-0.5 text-xs hover:bg-accent/50 opacity-75"
                    onMouseEnter={(e) => handleEntryMouseEnter(entry, e)}
                    onMouseLeave={handleEntryMouseLeave}
                  >
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleOpenInCodex(entry.id);
                      }}
                      aria-label={entry.name}
                      className="truncate text-left"
                      style={pillStyle ? { color: pillStyle.color } : undefined}
                    >
                      {entry.name}
                      {isCandidate ? (
                        <span className="ml-1 inline-flex items-center gap-0.5 text-muted-foreground/70">
                          <Sparkles className="h-3 w-3" />
                          {t("chat.context.spotlightCandidate")}
                        </span>
                      ) : (
                        <span className="ml-1 text-muted-foreground/70">
                          {t("chat.context.autoLabel")}
                        </span>
                      )}
                    </button>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => onPin(entry.id)}
                        disabled={actionsDisabled}
                        className="hover:text-foreground text-muted-foreground/70 disabled:cursor-not-allowed disabled:opacity-50"
                        aria-label={t("chat.context.pinEntry", {
                          name: entry.name,
                        })}
                      >
                        <Spotlight className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onRemoveAuto(entry.id)}
                        disabled={actionsDisabled}
                        className="hover:text-destructive text-muted-foreground/70 disabled:cursor-not-allowed disabled:opacity-50"
                        aria-label={t("chat.context.unpinEntry", {
                          name: entry.name,
                        })}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>,
          document.body,
        )}

      {/* Codex エントリ hover ポップオーバー（ドロップダウン右側に表示） */}
      {open &&
        hoveredEntry &&
        createPortal(
          <div
            className="fixed z-[60] w-64 rounded-lg border border-border bg-popover p-3 shadow-md"
            style={{
              left: hover.rect.right + 4,
              top: hover.rect.top,
            }}
            onMouseEnter={() => {
              if (hideTimerRef.current) {
                clearTimeout(hideTimerRef.current);
                hideTimerRef.current = null;
              }
            }}
            onMouseLeave={() => setHover(null)}
          >
            <CodexEntryPopoverContent
              entry={hoveredEntry}
              resolvedSummary={resolvedSummaryFor?.(hoveredEntry.id)}
              dotColor={resolvedColor?.fg ?? "#888888"}
              typeLabel={getTypeLabel(hoveredEntry.type)}
              onOpenInCodex={() => handleOpenInCodex(hoveredEntry.id)}
            />
          </div>,
          document.body,
        )}
    </div>
  );
}

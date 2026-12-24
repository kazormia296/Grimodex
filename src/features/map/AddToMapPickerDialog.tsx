import { createPortal } from "react-dom";
import { useState, useEffect, useRef, useMemo } from "react";
import { exportPlainText } from "@/features/export/exportPlainText";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useTreeStore } from "@/features/tree/treeStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { upsertNodePosition } from "./mapApi";
import type { MapNodePositionRecord } from "./types";

type EntityType = "scene" | "note" | "codex" | "snippet";

function typeLabel(t: TFunction, type: EntityType): string {
  switch (type) {
    case "scene":
      return t("map.nodeType.scene");
    case "note":
      return t("map.nodeType.note");
    case "codex":
      return t("map.nodeType.codex");
    case "snippet":
      return t("map.nodeType.snippet");
  }
}

interface AddToMapPickerDialogProps {
  boardId: string;
  initialType?: EntityType;
  /** Map 中心 (flow 座標) を返す。MapCanvas の getSpawnPosition を渡す。
   *  window.innerWidth/2 ベースの自前計算だと Map が region に部分占有
   *  しているレイアウトでズレるため必須。 */
  getSpawnPosition: () => { x: number; y: number };
  onPicked?: (position: MapNodePositionRecord) => void;
  onClose: () => void;
}

export function AddToMapPickerDialog({
  boardId,
  initialType = "scene",
  getSpawnPosition,
  onPicked,
  onClose,
}: AddToMapPickerDialogProps) {
  const { t } = useTranslation();
  const [entityType, setEntityType] = useState<EntityType>(initialType);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  const treeNodes = useTreeStore((s) => s.nodes);
  const codexEntries = useCodexStore((s) => s.entries);
  const snippetEntries = useSnippetStore((s) => s.entries);
  const snippetPlainText = useMemo(
    () =>
      new Map(
        snippetEntries.map((s) => [
          s.id,
          s.title ? "" : exportPlainText(s.content),
        ]),
      ),
    [snippetEntries],
  );

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    setQuery("");
  }, [entityType]);

  // Escape でどこにフォーカスがあっても閉じられるようにする (WCAG 2.1.1)。
  // capture で先取りし、Map 側など後続の Escape 処理へ流さない。
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", handler, { capture: true });
    return () =>
      window.removeEventListener("keydown", handler, { capture: true });
  }, [onClose]);

  const lower = query.toLowerCase();

  const items: { id: string; label: string }[] = (() => {
    if (entityType === "scene") {
      return treeNodes
        .filter(
          (n) =>
            n.nodeType === "scene" &&
            (lower === "" || n.title.toLowerCase().includes(lower)),
        )
        .map((n) => ({ id: n.id, label: n.title || t("common.untitled") }));
    }
    if (entityType === "note") {
      return treeNodes
        .filter(
          (n) =>
            n.nodeType === "note" &&
            (lower === "" || n.title.toLowerCase().includes(lower)),
        )
        .map((n) => ({ id: n.id, label: n.title || t("common.untitled") }));
    }
    if (entityType === "codex") {
      return codexEntries
        .filter((e) => lower === "" || e.name.toLowerCase().includes(lower))
        .map((e) => ({ id: e.id, label: e.name || t("common.untitled") }));
    }
    // snippet
    return snippetEntries
      .filter((s) => {
        const text = s.title || snippetPlainText.get(s.id)?.slice(0, 80) || "";
        return lower === "" || text.toLowerCase().includes(lower);
      })
      .map((s) => ({
        id: s.id,
        label:
          s.title ||
          snippetPlainText.get(s.id)?.slice(0, 60) ||
          t("map.picker.empty"),
      }));
  })();

  async function handleSelect(id: string) {
    const { x, y } = getSpawnPosition();

    const args =
      entityType === "scene" || entityType === "note"
        ? { boardId, nodeRefType: entityType, treeNodeId: id, x, y }
        : entityType === "codex"
          ? { boardId, nodeRefType: "codex" as const, codexEntryId: id, x, y }
          : { boardId, nodeRefType: "snippet" as const, snippetId: id, x, y };

    const inserted = await upsertNodePosition(args);
    onPicked?.(inserted as MapNodePositionRecord);
    onClose();
  }

  return createPortal(
    <div
      role="presentation"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 9999,
        background: "rgba(0,0,0,0.4)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("map.picker.dialogLabel", "マップに追加")}
        style={{
          width: 400,
          maxHeight: "70vh",
          display: "flex",
          flexDirection: "column",
          background: "var(--popover)",
          border: "1px solid var(--border)",
          borderRadius: 8,
          boxShadow: "0 8px 24px rgba(0,0,0,0.2)",
          overflow: "hidden",
        }}
      >
        {/* Type tabs */}
        <div
          style={{
            display: "flex",
            borderBottom: "1px solid var(--border)",
            padding: "4px 8px 0",
            gap: 2,
          }}
        >
          {(["scene", "note", "codex", "snippet"] as EntityType[]).map(
            (type) => (
              <button
                key={type}
                type="button"
                onClick={() => setEntityType(type)}
                style={{
                  padding: "4px 12px",
                  fontSize: 12,
                  border: "none",
                  borderBottom:
                    entityType === type
                      ? "2px solid #534AB7"
                      : "2px solid transparent",
                  background: "transparent",
                  color:
                    entityType === type
                      ? "var(--foreground)"
                      : "var(--muted-foreground)",
                  cursor: "pointer",
                  fontWeight: entityType === type ? 600 : 400,
                }}
              >
                {typeLabel(t, type)}
              </button>
            ),
          )}
        </div>

        {/* Search */}
        <div
          style={{
            padding: "8px 12px",
            borderBottom: "1px solid var(--border)",
          }}
        >
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) =>
              // IME 変換キャンセルの Escape でダイアログを閉じない
              e.key === "Escape" && !e.nativeEvent.isComposing && onClose()
            }
            placeholder={t("map.picker.searchPlaceholder", {
              type: typeLabel(t, entityType),
            })}
            style={{
              width: "100%",
              padding: "6px 10px",
              fontSize: 13,
              border: "1px solid var(--border)",
              borderRadius: 5,
              background: "var(--background)",
              color: "var(--foreground)",
              outline: "none",
              boxSizing: "border-box",
            }}
          />
        </div>

        {/* List */}
        <div style={{ flex: 1, overflowY: "auto", padding: "4px 0" }}>
          {items.length === 0 ? (
            <div
              style={{
                padding: "16px 12px",
                textAlign: "center",
                fontSize: 12,
                color: "var(--muted-foreground)",
              }}
            >
              {query
                ? t("map.picker.noMatches")
                : t("map.picker.noItems", {
                    type: typeLabel(t, entityType),
                  })}
            </div>
          ) : (
            items.slice(0, 50).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => void handleSelect(item.id)}
                style={{
                  display: "block",
                  width: "100%",
                  padding: "7px 14px",
                  textAlign: "left",
                  fontSize: 13,
                  border: "none",
                  background: "transparent",
                  color: "var(--foreground)",
                  cursor: "pointer",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
                onMouseEnter={(e) =>
                  (e.currentTarget.style.background = "var(--accent)")
                }
                onMouseLeave={(e) =>
                  (e.currentTarget.style.background = "transparent")
                }
              >
                {item.label}
              </button>
            ))
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

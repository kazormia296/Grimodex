import {
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  getCurrentWorkspaceIdentity,
  getWorkspaceBindingRevision,
  subscribeCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
// 文言は節の chunk と一緒に読まれ、起動時の辞書には入らない。
import { ensureStateHistoryTranslations } from "../stateHistoryI18n";
import { useCodexStateHistoryStore } from "../stores/stateHistoryStore";
import {
  toCodexStateHistoryRows,
  toCodexStateHistorySceneRefs,
} from "../stateHistoryRows";
import { StateHistoryList } from "./StateHistoryList";

// 節の module が読まれた時に、文言を翻訳の辞書へ足す（登録は冪等）。
ensureStateHistoryTranslations();

interface StateHistorySectionProps {
  readonly entryId: string;
}

const MESSAGE_CLASS = "text-xs text-muted-foreground";
const BUTTON_CLASS =
  "rounded-md border border-border px-2 py-1 text-xs hover:bg-accent disabled:opacity-50";

/**
 * 年表タブの「変化の履歴」節（I3-2。旗が閉じている間は描かれない）。
 *
 * 項目が変わると、前の項目の頁を捨てて読み直す。節が外れると捨てる（store の契約どおり。
 * 同じ作品の再読込みでは通知されないので、ここで discard する）。
 * 読むのは一覧だけ。引用・内部の ID・内部キーは画面に出さない。
 */
export function StateHistorySection({ entryId }: StateHistorySectionProps) {
  const { t } = useTranslation();
  const storeEntryId = useCodexStateHistoryStore((s) => s.entryId);
  const includeDeleted = useCodexStateHistoryStore((s) => s.includeDeleted);
  const status = useCodexStateHistoryStore((s) => s.status);
  const items = useCodexStateHistoryStore((s) => s.items);
  const nextCursor = useCodexStateHistoryStore((s) => s.nextCursor);
  const loadingMore = useCodexStateHistoryStore((s) => s.loadingMore);
  const failure = useCodexStateHistoryStore((s) => s.failure);
  const open = useCodexStateHistoryStore((s) => s.open);
  const reload = useCodexStateHistoryStore((s) => s.reload);
  const loadMore = useCodexStateHistoryStore((s) => s.loadMore);
  const setIncludeDeleted = useCodexStateHistoryStore(
    (s) => s.setIncludeDeleted,
  );
  const nodes = useTreeStore((s) => s.nodes);

  // 項目（entryId）が変わった時と、画面を外した時に、store の読みを捨てる。
  useEffect(
    () => () => useCodexStateHistoryStore.getState().discard(),
    [entryId],
  );

  // 項目を開く。作業場の切替などで store が読みを捨てると、項目は null に戻る。その時に限り、作業場が
  // 今あれば開き直す（開き直さないと「読み込み中…」で止まる）。別の項目が開いている時は開かない
  // （節が二つ並んでも互いに開き直し合わない）。作業場が無い間は読まない。作業場の改定（数）を購読して、
  // 切替や元への復帰で効果を走らせ直す。識別の object は呼ぶたびに新しく作られ、購読の値には使えない。
  const bindingRevision = useSyncExternalStore(
    subscribeCurrentWorkspaceIdentity,
    getWorkspaceBindingRevision,
  );
  useEffect(() => {
    if (
      useCodexStateHistoryStore.getState().entryId === null &&
      getCurrentWorkspaceIdentity() !== null
    ) {
      void open(entryId);
    }
  }, [entryId, storeEntryId, bindingRevision, open]);

  const rows = useMemo(() => toCodexStateHistoryRows(items), [items]);
  const sceneNameByOrdinal = useMemo(() => {
    const titles = new Map<string, string>();
    for (const node of nodes) {
      if (node.nodeType === "scene") titles.set(node.id, node.title);
    }
    return new Map(
      toCodexStateHistorySceneRefs(items).map((ref) => {
        const title = titles.get(ref.sceneId);
        return [ref.ordinal, title ? title : null] as const;
      }),
    );
  }, [items, nodes]);

  const isCurrent = storeEntryId === entryId;
  const loading = !isCurrent || status === "loading";
  const retryButton = (
    <button
      type="button"
      onClick={() => void reload()}
      className={BUTTON_CLASS}
    >
      {t("common.retry")}
    </button>
  );

  let body: ReactNode;
  if (loading) {
    body = <p className={MESSAGE_CLASS}>{t("common.loading")}</p>;
  } else if (status === "failed") {
    body =
      failure === "EntryNotFound" ? (
        <p className={MESSAGE_CLASS}>{t("codex.stateHistory.entryNotFound")}</p>
      ) : (
        <>
          <p className={MESSAGE_CLASS}>{t("codex.stateHistory.unavailable")}</p>
          {retryButton}
        </>
      );
  } else if (status === "idle") {
    // 静止で読みが取り消された後。項目は残っているので、読み直せるようにする。
    body = retryButton;
  } else {
    body = (
      <>
        {items.length === 0 ? (
          <p className={MESSAGE_CLASS}>{t("codex.stateHistory.empty")}</p>
        ) : (
          <StateHistoryList
            rows={rows}
            sceneNameByOrdinal={sceneNameByOrdinal}
          />
        )}
        {failure === "InvalidCursor" ? (
          <>
            <p className={MESSAGE_CLASS}>
              {t("codex.stateHistory.invalidCursor")}
            </p>
            <button
              type="button"
              onClick={() => void reload()}
              className={BUTTON_CLASS}
            >
              {t("codex.stateHistory.reloadFirst")}
            </button>
          </>
        ) : null}
        {failure === "Unavailable" ? (
          <p className={MESSAGE_CLASS}>{t("codex.stateHistory.unavailable")}</p>
        ) : null}
        {nextCursor !== null ? (
          <button
            type="button"
            disabled={loadingMore}
            onClick={() => void loadMore()}
            className={BUTTON_CLASS}
          >
            {loadingMore
              ? t("common.loading")
              : t("codex.stateHistory.loadMore")}
          </button>
        ) : null}
      </>
    );
  }

  return (
    <section
      aria-label={t("codex.stateHistory.title")}
      className="mt-4 space-y-2 border-t border-border pt-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold">
          {t("codex.stateHistory.title")}
        </h4>
        <button
          type="button"
          disabled={loading}
          onClick={() => void setIncludeDeleted(!includeDeleted)}
          className={BUTTON_CLASS}
        >
          {t(
            includeDeleted
              ? "codex.stateHistory.hideDeleted"
              : "codex.stateHistory.showDeleted",
          )}
        </button>
      </div>
      {body}
    </section>
  );
}

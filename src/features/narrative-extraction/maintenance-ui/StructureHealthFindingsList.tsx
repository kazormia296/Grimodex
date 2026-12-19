import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { readStructureHealthListPage } from "@/application/narrative-extraction/structureHealthList";
import {
  buildRows,
  buildSpellingIndex,
  type SpellingIndex,
} from "./structureHealthRows";
import { readEntrySurfaceRows } from "./structureHealthSurfaces";
import type { StructureHealthListView } from "@/lib/structureHealth";
import { StructureHealthFindingRow } from "./StructureHealthFindingRow";

interface Props {
  readonly projectId: string;
  /** 提案が一つも無い時だけ true。空の文は、一覧に行が無い時だけ出す。 */
  readonly nothingToInspect: boolean;
}

type ListState =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | {
      readonly kind: "ready";
      readonly view: StructureHealthListView;
      readonly index: SpellingIndex;
    };

export default function StructureHealthFindingsList({
  projectId,
  nothingToInspect,
}: Props) {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<ListState>({ kind: "loading" });
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const loadingMoreRef = useRef(false);
  // 読みの世代。作品が変わった時・閉じた時・読み直す時に進め、古い応答を捨てる。
  const generationRef = useRef(0);

  useEffect(() => {
    const generation = ++generationRef.current;
    const isCurrent = () => generation === generationRef.current;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setMoreFailed(false);
    setState({ kind: "loading" });
    void Promise.all([
      readStructureHealthListPage(projectId),
      readEntrySurfaceRows(projectId),
    ])
      .then(([view, surfaces]) => {
        if (isCurrent()) {
          setState({
            kind: "ready",
            view,
            index: buildSpellingIndex(surfaces),
          });
        }
      })
      .catch(() => {
        if (isCurrent()) setState({ kind: "failed" });
      });
    return () => {
      generationRef.current += 1;
    };
  }, [projectId, reloadToken]);

  async function loadMore() {
    if (state.kind !== "ready" || loadingMoreRef.current) return;
    const previous = state.view;
    const cursor = previous.nextCursor;
    if (cursor === null) return;

    const generation = generationRef.current;
    const isCurrent = () => generation === generationRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setMoreFailed(false);
    try {
      const nextPage = await readStructureHealthListPage(projectId, cursor);
      if (!isCurrent()) return;
      if (nextPage.lineage !== previous.lineage) {
        // 別の作品の状態の頁は、先に読んだ頁と混ぜない。先頭から読み直す。
        // （読めない数・完全さは最新の頁の値を使う。設計どおり。）
        setReloadToken((token) => token + 1);
        return;
      }
      setState((current) =>
        current.kind === "ready"
          ? {
              ...current,
              view: {
                ...nextPage,
                findings: [...current.view.findings, ...nextPage.findings],
              },
            }
          : current,
      );
    } catch {
      if (isCurrent()) setMoreFailed(true);
    } finally {
      if (isCurrent()) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }

  // 提案が無い時の文。一覧に行が無い時（読めなかった時を含む）だけ出す。同名の注意の行が
  // あれば、「対象がまだ無い」という文は出さない。
  const emptyNote = nothingToInspect ? (
    <p className="text-muted-foreground" data-testid="structure-health-empty">
      {t("narrativeMaintenance.inbox.empty", "点検の対象がまだありません。")}
    </p>
  ) : null;

  if (state.kind === "loading") {
    return (
      <p className="mt-3 text-xs text-muted-foreground">
        {t("narrativeMaintenance.inbox.loading", "数えています…")}
      </p>
    );
  }
  if (state.kind === "failed") {
    return (
      <>
        {emptyNote}
        <p
          className="mt-3 text-xs text-muted-foreground"
          data-testid="structure-health-findings-failed"
          role="alert"
        >
          {t(
            "narrativeMaintenance.inbox.failed",
            "件数を読み込めませんでした。閉じてもう一度開くと、読み直します。",
          )}
        </p>
      </>
    );
  }

  const rows = buildRows(state.view, state.index);
  const count = (value: number) =>
    t("narrativeMaintenance.inbox.countUnit", "{{value}}件", { value });
  const locale = i18n.resolvedLanguage ?? i18n.language;

  return (
    <section className="mt-3 space-y-2 text-xs" aria-busy={loadingMore}>
      {rows.length === 0 && emptyNote}
      <dl className="space-y-1 text-sm">
        <div className="flex justify-between gap-3">
          <dt>{t("narrativeMaintenance.health.uncheckedLabel")}</dt>
          <dd data-testid="structure-health-unchecked">
            {count(state.view.uncheckedEntryCount)}
          </dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt>{t("narrativeMaintenance.health.unrecordedLabel")}</dt>
          <dd data-testid="structure-health-unrecorded">
            {count(state.view.unrecordedCount)}
          </dd>
        </div>
      </dl>
      <p className="text-muted-foreground">
        {t("narrativeMaintenance.health.listNote")}
      </p>
      {!state.view.relatedComplete && (
        <p className="text-muted-foreground">
          {t("narrativeMaintenance.health.incompleteNote")}
        </p>
      )}
      {rows.length > 0 && (
        <ul className="space-y-2">
          {rows.map((row, index) => (
            <StructureHealthFindingRow
              key={index}
              row={row}
              locale={locale}
              t={t}
              incomplete={!state.view.relatedComplete}
            />
          ))}
        </ul>
      )}
      {state.view.nextCursor !== null && (
        <div>
          <button
            type="button"
            className="rounded border border-border px-2 py-1"
            disabled={loadingMore}
            onClick={() => void loadMore()}
          >
            {t("narrativeMaintenance.health.showMore")}
          </button>
          {loadingMore && (
            <p className="text-muted-foreground">
              {t("narrativeMaintenance.inbox.loading", "数えています…")}
            </p>
          )}
          {moreFailed && (
            <p
              className="text-muted-foreground"
              data-testid="structure-health-findings-failed"
              role="alert"
            >
              {t(
                "narrativeMaintenance.inbox.failed",
                "件数を読み込めませんでした。閉じてもう一度開くと、読み直します。",
              )}
            </p>
          )}
        </div>
      )}

      {rows.length > 0 && (
        <div className="space-y-1 text-muted-foreground">
          <p>{t("narrativeMaintenance.health.noteSameName")}</p>
          <p>{t("narrativeMaintenance.health.noteAliasConflict")}</p>
          <p>{t("narrativeMaintenance.health.noteDecisionReset")}</p>
        </div>
      )}
    </section>
  );
}

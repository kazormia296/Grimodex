import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  recordStructureHealthDecision,
  type SnoozeChoice,
} from "@/application/narrative-extraction/structureHealthDecision";
import { readStructureHealthListPage } from "@/application/narrative-extraction/structureHealthList";
import type {
  StructureHealthDecision,
  StructureHealthListView,
} from "@/lib/structureHealth";
import {
  buildRowEntries,
  buildSpellingIndex,
  type SpellingIndex,
} from "./structureHealthRows";
import { readEntrySurfaceRows } from "./structureHealthSurfaces";
import { StructureHealthFindingRow } from "./StructureHealthFindingRow";
import "./structureHealthRecountTranslations";

interface Props {
  readonly projectId: string;
  /** 提案が一つも無い時だけ true。空の文は、一覧に行が無い時だけ出す。 */
  readonly nothingToInspect: boolean;
  /** ライセンスの制限中は true。判断のボタンを押せなくし、制限の文を出す（親の判定を受け取る）。 */
  readonly restricted: boolean;
}

type ListState =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | {
      readonly kind: "ready";
      readonly view: StructureHealthListView;
      readonly index: SpellingIndex;
    };

/** 判断の結果の注。refused は記録されなかった（N2）、stale は別の窓で先に変わっていた（N3）。 */
type DecisionNote = "refused" | "stale" | null;

export default function StructureHealthFindingsList({
  projectId,
  nothingToInspect,
  restricted,
}: Props) {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<ListState>({ kind: "loading" });
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [decisionNote, setDecisionNote] = useState<DecisionNote>(null);
  // 判断を送信中の行（view.findings の位置）。送信中の行の判断は押せない（連打の防止）。
  const [pending, setPending] = useState<ReadonlySet<number>>(() => new Set());
  // 「あとで確認」の期限の選びを出している行（view.findings の位置）。
  const [snoozeOpenIndex, setSnoozeOpenIndex] = useState<number | null>(null);
  const loadingMoreRef = useRef(false);
  const pendingRef = useRef<Set<number>>(new Set());
  // 読みの世代。作品が変わった時・閉じた時・読み直す時に進め、古い応答を捨てる。
  const generationRef = useRef(0);

  useEffect(() => {
    setDecisionNote(null);
  }, [projectId]);

  useEffect(() => {
    const generation = ++generationRef.current;
    const isCurrent = () => generation === generationRef.current;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setMoreFailed(false);
    pendingRef.current.clear();
    setPending(new Set());
    setSnoozeOpenIndex(null);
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

  // 判断を記録する。読みの応答と同じく、世代が変わった後の応答は捨てる。
  async function decide(
    findingIndex: number,
    decision: StructureHealthDecision,
    snoozeChoice?: SnoozeChoice,
  ) {
    if (state.kind !== "ready" || restricted) return;
    if (pendingRef.current.has(findingIndex)) return;
    const view = state.view;
    const finding = view.findings[findingIndex];
    if (finding === undefined) return;

    const generation = generationRef.current;
    const isCurrent = () => generation === generationRef.current;
    pendingRef.current.add(findingIndex);
    setPending(new Set(pendingRef.current));
    setSnoozeOpenIndex(null);
    setDecisionNote(null);
    try {
      const outcome = await recordStructureHealthDecision({
        projectId,
        lineage: view.lineage,
        finding,
        decision,
        snoozeChoice,
      });
      if (!isCurrent()) return;
      if (outcome.outcome === "applied") {
        // 行の版が変わるため、先頭から読み直す。
        setReloadToken((token) => token + 1);
      } else if (outcome.outcome === "stale") {
        setDecisionNote("stale");
        setReloadToken((token) => token + 1);
      }
      // unchanged は何もしない（同じ内容が既に記録されている）。
    } catch {
      if (isCurrent()) setDecisionNote("refused");
    } finally {
      if (isCurrent()) {
        pendingRef.current.delete(findingIndex);
        setPending(new Set(pendingRef.current));
      }
    }
  }

  const decisionNoteNode =
    decisionNote === null ? null : (
      <p
        className="text-muted-foreground"
        role={decisionNote === "stale" ? "status" : "alert"}
        data-testid={`structure-health-decision-${decisionNote}`}
      >
        {decisionNote === "stale"
          ? t("narrativeMaintenance.health.decisionStale")
          : t("narrativeMaintenance.health.decisionRefused")}
      </p>
    );

  // 提案が無い時の文。一覧に行が無い時（読めなかった時を含む）だけ出す。同名の注意の行が
  // あれば、「対象がまだ無い」という文は出さない。
  const emptyNote = nothingToInspect ? (
    <p className="text-muted-foreground" data-testid="structure-health-empty">
      {t("narrativeMaintenance.inbox.empty", "点検の対象がまだありません。")}
    </p>
  ) : null;

  if (state.kind === "loading") {
    return (
      <>
        {decisionNoteNode}
        <p className="mt-3 text-xs text-muted-foreground">
          {t("narrativeMaintenance.inbox.loading", "数えています…")}
        </p>
      </>
    );
  }
  if (state.kind === "failed") {
    return (
      <>
        {decisionNoteNode}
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

  const entries = buildRowEntries(state.view, state.index);
  const count = (value: number) =>
    t("narrativeMaintenance.inbox.countUnit", "{{value}}件", { value });
  const locale = i18n.resolvedLanguage ?? i18n.language;

  return (
    <section className="mt-3 space-y-2 text-xs" aria-busy={loadingMore}>
      {decisionNoteNode}
      {entries.length === 0 && emptyNote}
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
      {entries.length > 0 && restricted && (
        <p
          className="text-muted-foreground"
          data-testid="structure-health-restricted"
        >
          {t("license.banner.restricted")}
        </p>
      )}
      {entries.length > 0 && (
        <ul className="space-y-2">
          {entries.map(({ row, findingIndex }) => (
            <StructureHealthFindingRow
              key={findingIndex}
              row={row}
              locale={locale}
              t={t}
              incomplete={!state.view.relatedComplete}
              decision={{
                disabled: restricted || pending.has(findingIndex),
                snoozeOpen: snoozeOpenIndex === findingIndex,
                onToggleSnooze: () =>
                  setSnoozeOpenIndex((current) =>
                    current === findingIndex ? null : findingIndex,
                  ),
                onDecide: (decision, snoozeChoice) =>
                  void decide(findingIndex, decision, snoozeChoice),
              }}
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

      {entries.length > 0 && (
        <div className="space-y-1 text-muted-foreground">
          <p>{t("narrativeMaintenance.health.noteSameName")}</p>
          <p>{t("narrativeMaintenance.health.noteAliasConflict")}</p>
          <p>{t("narrativeMaintenance.health.noteDecisionReset")}</p>
          <p>{t("narrativeMaintenance.health.noteRestoreRecount")}</p>
          <p>{t("narrativeMaintenance.health.noteBackupRestoreRecount")}</p>
        </div>
      )}
    </section>
  );
}

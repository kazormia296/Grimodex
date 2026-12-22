import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ResponsiveAlertDialog } from "@/components/ui/responsive-alert-dialog";
import type { RedecidableProposalItem } from "@/application/narrative-extraction/nativeApi";
import { useTreeStore } from "@/features/tree/treeStore";
import { tryAcquireChronicleAction } from "./chronicleActionLock";
import { ensureChronicleActionResultTranslations } from "./chronicleActionResultText";
import {
  loadAllRedecidableProposals,
  reapproveInChunks,
  summarizeRemovals,
  type ReapproveInChunksResult,
} from "./chronicleReapproveAll";
import {
  describeReapprovalReason,
  describeRemoval,
  describeRemovedVia,
  formatRejectedAt,
  type ReapprovalTranslate,
} from "./chronicleReapprovalText";

/** Rows rendered at once. "全部" still covers every row that was read. */
const ROW_STEP = 100;
/** Rows listed under "承認し直せませんでした". */
const SKIPPED_SHOWN = 20;

type ListState =
  | { readonly status: "loading" }
  | { readonly status: "failed" }
  | {
      readonly status: "ready";
      readonly items: readonly RedecidableProposalItem[];
    };

interface Outcome {
  readonly result: ReapproveInChunksResult;
  /** Titles of the targets as they were on screen when the press happened. */
  readonly titles: ReadonlyMap<string, string>;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string | null;
  /** After a press that may have changed approvals, so other screens re-read. */
  onApproved?: () => void;
}

/**
 * SRD/1 RD3／RA7: every applied proposal of the project that Native judges
 * re-approvable, one press per row, and "全部を承認し直す" behind a
 * confirmation (the only place that asks). The screen never decides whether a
 * proposal can be re-approved.
 */
export function ChronicleReapproveAllDialog({
  open,
  onOpenChange,
  projectId,
  onApproved,
}: Props) {
  ensureChronicleActionResultTranslations();
  const { t } = useTranslation();
  const translate: ReapprovalTranslate = (key, fallback, values) =>
    t(key, fallback, values);
  const nodes = useTreeStore((state) => state.nodes);
  const sceneTitles = useMemo(
    () => new Map(nodes.map((node) => [node.id, node.title])),
    [nodes],
  );
  const [list, setList] = useState<ListState>({ status: "loading" });
  const [shown, setShown] = useState(ROW_STEP);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  // Bumped on close and project change: reads and notes from before it are
  // dropped. A press already confirmed keeps sending its chunks after a close;
  // only a project change stops it before the next chunk.
  const generation = useRef(0);
  const projectRef = useRef(projectId);
  projectRef.current = projectId;
  const reads = useRef(0);
  const pressing = useRef(false);

  const reload = useCallback(async () => {
    if (!projectId) return;
    const session = generation.current;
    const read = ++reads.current;
    const isCurrent = () =>
      generation.current === session && reads.current === read;
    setList({ status: "loading" });
    try {
      const result = await loadAllRedecidableProposals(projectId, isCurrent);
      if (!result.stopped) {
        setList({ status: "ready", items: result.items });
      }
    } catch {
      // Never shown as an empty list.
      if (isCurrent()) setList({ status: "failed" });
    }
  }, [projectId]);

  useEffect(() => {
    if (!open) return;
    setShown(ROW_STEP);
    setOutcome(null);
    setConfirming(false);
    setBusy(false);
    setBlocked(false);
    pressing.current = false;
    void reload();
    return () => {
      generation.current += 1;
    };
  }, [open, reload]);

  const titleOf = (item: RedecidableProposalItem) =>
    item.title?.trim() || t("chronicle.reapproveAll.noTitle", "（題なし）");

  const reapprove = async (targets: readonly RedecidableProposalItem[]) => {
    if (!projectId || pressing.current || targets.length === 0) return;
    const release = tryAcquireChronicleAction(projectId);
    setConfirming(false);
    setBlocked(!release);
    if (!release) return;
    pressing.current = true;
    setBusy(true);
    setOutcome(null);
    const session = generation.current;
    try {
      const titles = new Map(
        targets.map((item) => [item.proposalId, titleOf(item)]),
      );
      let result: ReapproveInChunksResult;
      try {
        result = await reapproveInChunks(
          projectId,
          targets.map(({ proposalId, revisionId }) => ({
            proposalId,
            revisionId,
          })),
          () => projectRef.current === projectId,
        );
      } catch (error) {
        result = {
          approved: 0,
          skipped: [],
          failed: [],
          stopped: true,
          unprocessed: 0,
          error,
        };
      }
      // Approvals are committed one by one, so other screens re-read even when
      // this press ended early.
      onApproved?.();
      if (generation.current !== session) return;
      setOutcome({ result, titles });
      await reload();
    } finally {
      release();
      if (generation.current === session) {
        pressing.current = false;
        setBusy(false);
      }
    }
  };

  const items = list.status === "ready" ? list.items : [];
  const summary = summarizeRemovals(items);
  const breakdown = [
    ...summary.byRemovedVia.map(({ removedVia, count }) =>
      t(
        "chronicle.reapproveAll.breakdownItem",
        "{{via}}で外れた {{count}} 件",
        {
          via: describeRemovedVia(removedVia, translate) ?? removedVia,
          count,
        },
      ),
    ),
    ...(summary.unknownCount > 0
      ? [
          t(
            "chronicle.reapproveAll.breakdownUnknown",
            "操作が分からない {{count}} 件",
            { count: summary.unknownCount },
          ),
        ]
      : []),
  ].join(t("chronicle.reapproveAll.separator", "、"));
  const oldest = formatRejectedAt(summary.oldestRejectedAt);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[85vh] max-w-2xl flex-col"
        data-testid="chronicle-reapprove-all"
      >
        <DialogHeader>
          <DialogTitle>
            {t("chronicle.reapproveAll.title", "承認が外れた提案（作品全体）")}
          </DialogTitle>
          <DialogDescription>
            {t(
              "chronicle.reapproveAll.description",
              "年表から出来事が消えて承認が外れ、今は出来事が年表にある提案です。承認し直すと、また使われます。",
            )}
          </DialogDescription>
        </DialogHeader>

        {outcome && <OutcomeNote outcome={outcome} translate={translate} />}
        {blocked && <p role="status">{t("chronicle.actionResult.busy")}</p>}

        <div className="min-h-0 flex-1 overflow-auto">
          {list.status === "loading" && (
            <p
              className="flex items-center gap-2 py-4 text-xs text-muted-foreground"
              role="status"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              {t("chronicle.reapproveAll.loading", "読み込んでいます…")}
            </p>
          )}
          {list.status === "failed" && (
            <div className="flex items-center gap-3 py-4 text-xs" role="alert">
              <span>
                {t(
                  "chronicle.reapproveAll.loadFailed",
                  "一覧を読み込めませんでした。",
                )}
              </span>
              <button
                type="button"
                onClick={() => void reload()}
                className="rounded border border-input px-2 py-1 hover:bg-muted"
              >
                {t("chronicle.reapproveAll.retry", "再読み込み")}
              </button>
            </div>
          )}
          {list.status === "ready" && items.length === 0 && (
            <p className="py-4 text-xs text-muted-foreground" role="status">
              {t(
                "chronicle.reapproveAll.empty",
                "承認し直せる提案はありません。",
              )}
            </p>
          )}
          {items.length > 0 && (
            <ul>
              {items.slice(0, shown).map((item) => {
                const scenes = item.evidenceSceneIds
                  .map((id) => sceneTitles.get(id))
                  .filter((title): title is string => Boolean(title));
                if (item.evidenceSceneIdsTruncated) {
                  scenes.push(t("chronicle.reapproveAll.moreScenes", "ほか"));
                }
                return (
                  <li
                    key={item.proposalId}
                    data-testid="chronicle-reapprove-all-row"
                    className="flex items-start gap-3 border-b border-border py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-sm">{titleOf(item)}</p>
                      {scenes.length > 0 && (
                        <p className="break-words text-xs text-muted-foreground">
                          {t(
                            "chronicle.reapproveAll.scenes",
                            "根拠の場面：{{scenes}}",
                            {
                              scenes: scenes.join(
                                t("chronicle.reapproveAll.separator", "、"),
                              ),
                            },
                          )}
                        </p>
                      )}
                      <p className="text-xs text-muted-foreground">
                        {describeRemoval(item, translate)}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void reapprove([item])}
                      aria-label={t(
                        "chronicle.reapproveAll.reapproveNamed",
                        "「{{title}}」を承認し直す",
                        { title: titleOf(item) },
                      )}
                      className="shrink-0 rounded border border-input px-2 py-1 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {t("chronicle.extract.reapprove", "承認し直す")}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {items.length > shown && (
            <button
              type="button"
              onClick={() => setShown((count) => count + ROW_STEP)}
              className="mt-2 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
            >
              {t(
                "chronicle.reapproveAll.showMore",
                "続きを表示（残り {{count}} 件）",
                { count: items.length - shown },
              )}
            </button>
          )}
        </div>

        <DialogFooter>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="rounded px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent"
          >
            {t("chronicle.reapproveAll.close", "閉じる")}
          </button>
          <button
            type="button"
            disabled={busy || items.length === 0}
            onClick={() => setConfirming(true)}
            className="inline-flex items-center gap-1 rounded bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy && (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
            )}
            {list.status === "ready" && items.length > 0
              ? t(
                  "chronicle.reapproveAll.allCount",
                  "全部を承認し直す（{{count}} 件）",
                  { count: items.length },
                )
              : t("chronicle.reapproveAll.all", "全部を承認し直す")}
          </button>
        </DialogFooter>

        <ResponsiveAlertDialog
          open={confirming && items.length > 0}
          onClose={() => setConfirming(false)}
          testId="chronicle-reapprove-all-confirm"
          title={t("chronicle.reapproveAll.all", "全部を承認し直す")}
          description={
            <>
              {t(
                "chronicle.reapproveAll.confirmCount",
                "{{count}} 件を承認し直します。",
                { count: items.length },
              )}{" "}
              {t("chronicle.reapproveAll.confirmBreakdown", "内訳：{{items}}", {
                items: breakdown,
              })}
              {oldest
                ? t(
                    "chronicle.reapproveAll.confirmOldest",
                    "（最も古いのは {{at}}）",
                    { at: oldest },
                  )
                : ""}
              {t(
                "chronicle.reapproveAll.confirmIntentional",
                "。意図して外した解釈も含まれます。",
              )}
            </>
          }
        >
          <DialogFooter className="gap-2 sm:justify-end">
            <button
              type="button"
              onClick={() => setConfirming(false)}
              className="rounded-md border border-input px-3 py-1.5 text-sm hover:bg-muted"
            >
              {t("common.cancel", "キャンセル")}
            </button>
            <button
              type="button"
              onClick={() => void reapprove(items)}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            >
              {t("chronicle.extract.reapprove", "承認し直す")}
            </button>
          </DialogFooter>
        </ResponsiveAlertDialog>
      </DialogContent>
    </Dialog>
  );
}

/** What one press did. Skipped rows leave the list, so they are named here. */
function OutcomeNote({
  outcome: { result, titles },
  translate,
}: {
  outcome: Outcome;
  translate: ReapprovalTranslate;
}) {
  const { t } = useTranslation();
  const reasons = new Map<string, string[]>();
  const add = (proposalId: string, reason: string) =>
    reasons.set(proposalId, [...(reasons.get(proposalId) ?? []), reason]);
  for (const { proposalId, reason } of result.skipped) {
    add(
      proposalId,
      describeReapprovalReason(reason, translate) ??
        t(
          "chronicle.extract.reapproveReason.unknown",
          "確かめられませんでした",
        ),
    );
  }
  for (const { proposalId } of result.failed) {
    add(
      proposalId,
      t("chronicle.extract.bulkReason.failed", "保存でエラーになりました"),
    );
  }
  const skipped = [...reasons.entries()];
  return (
    <div
      className="flex flex-col gap-1 rounded border border-border px-3 py-2 text-xs"
      role="status"
      data-testid="chronicle-reapprove-all-result"
    >
      <p>
        {t(
          "chronicle.extract.reapproveResultApproved",
          "{{count}} 件を承認し直しました。",
          { count: result.approved },
        )}
      </p>
      {"error" in result ? (
        <p role="alert">
          {t(
            "chronicle.reapproveAll.errored",
            "途中でエラーになりました。残っている分は一覧に出ます。",
          )}
        </p>
      ) : result.stopped ? (
        <p>
          {t(
            "chronicle.reapproveAll.stopped",
            "途中で止まりました。残っている分は一覧に出ます。",
          )}
        </p>
      ) : null}
      {skipped.length > 0 && (
        <>
          <p>
            {t(
              "chronicle.reapproveAll.skipped",
              "{{count}} 件は承認し直せませんでした：",
              { count: skipped.length },
            )}
          </p>
          <ul className="max-h-24 overflow-auto">
            {skipped.slice(0, SKIPPED_SHOWN).map(([proposalId, why]) => (
              <li key={proposalId} className="break-words">
                {titles.get(proposalId) ?? proposalId}
                {" — "}
                {why.join(t("chronicle.reapproveAll.separator", "、"))}
              </li>
            ))}
          </ul>
          {skipped.length > SKIPPED_SHOWN && (
            <p>
              {t("chronicle.reapproveAll.skippedMore", "ほか {{count}} 件", {
                count: skipped.length - SKIPPED_SHOWN,
              })}
            </p>
          )}
        </>
      )}
    </div>
  );
}

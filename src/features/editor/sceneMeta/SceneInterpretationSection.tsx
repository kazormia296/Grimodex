import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import type { SceneProposalItem } from "@/application/narrative-extraction/nativeApi";
import { reapproveInChunks } from "@/features/chronicle/chronicleReapproveAll";
import {
  describeReapprovalReason,
  describeRemoval,
  type ReapprovalTranslate,
} from "@/features/chronicle/chronicleReapprovalText";
import { CollapsibleSection } from "@/features/layout/CollapsibleSection";
import {
  chronicleStateText,
  duplicateNoteText,
  reapprovalTargets,
  relatedUseNote,
  reviewStateText,
  sourceStateText,
  type InterpretationTranslate,
} from "./sceneProposalPresentation";
import { useSceneProposals } from "./useSceneProposals";
import { ensureSceneInterpretationTranslations } from "./sceneInterpretationTranslations";

const PREFIX = "editor.sceneDetail.interpretation";

// The strings are in this section's lazy chunk, not in the startup dictionary.
ensureSceneInterpretationTranslations();
/** Quotes shown per card; the rest is said as a count, not hidden silently. */
const QUOTES_SHOWN = 2;

export interface SceneInterpretationSectionProps {
  readonly projectId: string | null;
  readonly sceneId: string | null;
  /** The name of a Scene for the evidence lines; `null` when unknown. */
  readonly sceneTitleOf: (sceneId: string) => string | null;
  /**
   * A signal that proposals may have arrived. A change reads again quietly,
   * and only after the section has been opened once (S1, S5): it never opens
   * the section, notifies, or moves the focus. Only the count changes.
   */
  readonly refreshKey?: unknown;
}

type ReapproveState =
  | { readonly kind: "idle" }
  | { readonly kind: "running" }
  | {
      readonly kind: "done";
      readonly approved: number;
      readonly skipped: number;
      readonly failed: number;
      readonly stopped: boolean;
    }
  | { readonly kind: "failed" };

/**
 * SRA/1 段 6 PR 2: the section 「この場面の解釈」 of the Scene detail pane.
 *
 * Closed by default; nothing is read until it is opened (S1). It lists the
 * proposals whose evidence is in this Scene (S2), each with three separate,
 * worded states (S3), and says when Native keeps one out of 関連する過去シーン
 * (S4). It shows Native's judgements as they are; it decides nothing.
 *
 * Not mounted anywhere yet: PR 3 puts it into the Scene detail pane together
 * with the approval buttons.
 */
export function SceneInterpretationSection({
  projectId,
  sceneId,
  sceneTitleOf,
  refreshKey,
}: SceneInterpretationSectionProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const proposals = useSceneProposals({
    projectId,
    sceneId,
    enabled: open,
    refreshKey,
  });
  const [reapprove, setReapprove] = useState<ReapproveState>({ kind: "idle" });
  const scope = `${projectId ?? ""}\u0000${sceneId ?? ""}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const pressing = useRef(false);
  useEffect(() => {
    setReapprove({ kind: "idle" });
  }, [scope]);

  if (!projectId || !sceneId) return null;

  const text: InterpretationTranslate = (key, fallback, values) =>
    t(key, fallback, values);
  const { items, status, hasMore, loadingMore, error } = proposals;
  const targets = reapprovalTargets(items);

  const countText =
    status === "ready" || items.length > 0
      ? hasMore
        ? t(`${PREFIX}.countMore`, "{{count}} 件以上", { count: items.length })
        : t(`${PREFIX}.count`, "{{count}} 件", { count: items.length })
      : null;

  const press = async () => {
    if (pressing.current || targets.length === 0) return;
    pressing.current = true;
    const started = scopeRef.current;
    setReapprove({ kind: "running" });
    try {
      const result = await reapproveInChunks(
        projectId,
        targets,
        () => scopeRef.current === started,
      );
      if (scopeRef.current !== started) return;
      setReapprove(
        result.error !== undefined
          ? { kind: "failed" }
          : {
              kind: "done",
              approved: result.approved,
              skipped: result.skipped.length,
              failed: result.failed.length,
              stopped: result.stopped,
            },
      );
      await proposals.reload();
    } finally {
      pressing.current = false;
    }
  };

  return (
    <div data-testid="scene-interpretation-section">
      <CollapsibleSection
        title={t(`${PREFIX}.title`, "この場面の解釈")}
        open={open}
        onToggle={() => setOpen((value) => !value)}
        actions={
          status === "loading" && items.length === 0 ? (
            <Loader2
              className="h-3 w-3 animate-spin text-muted-foreground"
              aria-label={t(`${PREFIX}.loading`, "読み込み中…")}
            />
          ) : countText ? (
            <span
              data-testid="scene-interpretation-count"
              className="text-[10px] text-muted-foreground"
            >
              {countText}
            </span>
          ) : null
        }
      >
        <div className="min-w-0 py-1 text-[11px]">
          {status === "loading" && items.length === 0 && (
            <p className="px-3 py-2 text-muted-foreground">
              {t(`${PREFIX}.loading`, "読み込み中…")}
            </p>
          )}
          {status === "error" && (
            <div role="alert" className="px-3 py-2">
              <p className="text-destructive">
                {t(`${PREFIX}.loadFailed`, "提案を読み込めませんでした")}
              </p>
              <button
                type="button"
                className="mt-1 rounded border border-border px-2 py-0.5 hover:bg-muted"
                onClick={() => void proposals.reload()}
              >
                {t(`${PREFIX}.retry`, "再読み込み")}
              </button>
            </div>
          )}
          {status === "ready" && items.length === 0 && (
            <p className="px-3 py-2 text-muted-foreground">
              {t(`${PREFIX}.empty`, "この場面を根拠にする提案はありません")}
            </p>
          )}
          {items.length > 0 && (
            <ul>
              {items.map((item) => (
                <SceneProposalCard
                  key={item.proposalId}
                  item={item}
                  sceneTitleOf={sceneTitleOf}
                  text={text}
                />
              ))}
            </ul>
          )}
          {status === "ready" && error != null && (
            <p role="status" className="px-3 py-1 text-muted-foreground">
              {t(
                `${PREFIX}.refreshFailed`,
                "最新の状態を読み込めませんでした。表示は前に読んだものです",
              )}
            </p>
          )}
          {hasMore && (
            <div className="px-3 py-1">
              <button
                type="button"
                disabled={loadingMore}
                className="rounded border border-border px-2 py-0.5 hover:bg-muted disabled:opacity-50"
                onClick={() => void proposals.loadMore()}
              >
                {t(`${PREFIX}.loadMore`, "続きを読み込む")}
              </button>
            </div>
          )}
          {targets.length > 0 && (
            <div className="border-t border-border px-3 py-2">
              <button
                type="button"
                data-testid="scene-interpretation-reapprove"
                disabled={reapprove.kind === "running"}
                className="rounded border border-border px-2 py-0.5 text-left hover:bg-muted disabled:opacity-50"
                onClick={() => void press()}
              >
                {t(
                  `${PREFIX}.reapprove.button`,
                  "この場面の分を承認し直す（対象 {{count}} 件）",
                  { count: targets.length },
                )}
              </button>
              {hasMore && (
                <p className="mt-1 text-muted-foreground">
                  {t(
                    `${PREFIX}.reapprove.partial`,
                    "読み込んだ分だけが対象です。続きを読み込むと、対象が増えることがあります。",
                  )}
                </p>
              )}
            </div>
          )}
          <ReapproveNote state={reapprove} text={text} />
        </div>
      </CollapsibleSection>
    </div>
  );
}

function ReapproveNote({
  state,
  text,
}: {
  readonly state: ReapproveState;
  readonly text: InterpretationTranslate;
}) {
  if (state.kind === "idle") return null;
  let message: string;
  if (state.kind === "running") {
    message = text(`${PREFIX}.reapprove.running`, "承認し直しています…", {});
  } else if (state.kind === "failed") {
    message = text(
      `${PREFIX}.reapprove.failed`,
      "承認し直せませんでした。時間をおいて、もう一度お試しください",
      {},
    );
  } else {
    message = text(
      `${PREFIX}.reapprove.done`,
      "{{approved}} 件を承認し直しました",
      { approved: state.approved },
    );
    if (state.skipped > 0 || state.failed > 0 || state.stopped) {
      message += text(
        `${PREFIX}.reapprove.doneRest`,
        "（対象外 {{skipped}} 件、失敗 {{failed}} 件{{stopped}}）",
        {
          skipped: state.skipped,
          failed: state.failed,
          stopped: state.stopped
            ? text(`${PREFIX}.reapprove.stopped`, "。途中で止まりました", {})
            : "",
        },
      );
    }
  }
  return (
    <p
      role="status"
      data-testid="scene-interpretation-reapprove-note"
      className="px-3 pb-2 text-muted-foreground"
    >
      {message}
    </p>
  );
}

function StateChip({
  label,
  value,
}: {
  readonly label: string;
  readonly value: string;
}) {
  // The category is words, not a colour: "確認 承認済み".
  return (
    <span className="inline-flex max-w-full items-baseline gap-1 rounded border border-border px-1.5 py-0.5 text-[10px]">
      <span className="text-muted-foreground">{label}</span>
      <span className="break-words text-foreground">{value}</span>
    </span>
  );
}

function SceneProposalCard({
  item,
  sceneTitleOf,
  text,
}: {
  readonly item: SceneProposalItem;
  readonly sceneTitleOf: (sceneId: string) => string | null;
  readonly text: InterpretationTranslate;
}) {
  const reapprovalText: ReapprovalTranslate = (key, fallback, values) =>
    text(key, fallback, values);
  const unknownScene = text(`${PREFIX}.unknownScene`, "（名前のない場面）");
  const quotes = item.evidence.slice(0, QUOTES_SHOWN);
  const moreQuotes =
    item.evidence.length > quotes.length || item.evidenceTruncated;
  const others = item.otherSceneIds.map(
    (sceneId) => sceneTitleOf(sceneId) ?? unknownScene,
  );
  const related = relatedUseNote(item.relatedUse, text);
  const duplicate = duplicateNoteText(item.probableDuplicate, text);
  const removed = item.rejectedBy === "event-removed";
  const whyNot = removed
    ? describeReapprovalReason(
        item.reapproval.available ? null : item.reapproval.reason,
        reapprovalText,
      )
    : null;

  return (
    <li
      data-testid="scene-interpretation-card"
      className="min-w-0 space-y-1 border-t border-border px-3 py-2"
    >
      <p className="break-words font-medium text-foreground">
        {item.title ?? text(`${PREFIX}.untitled`, "（題なし）")}
      </p>
      {quotes.map((quote, index) => (
        <figure key={index} className="m-0 min-w-0">
          <blockquote className="m-0 break-words border-l-2 border-border pl-2 text-muted-foreground">
            {quote.quote}
          </blockquote>
          <figcaption className="break-words pl-2 text-[10px] text-muted-foreground">
            {sceneTitleOf(quote.sceneId) ?? unknownScene}
          </figcaption>
        </figure>
      ))}
      {moreQuotes && (
        <p className="text-[10px] text-muted-foreground">
          {text(`${PREFIX}.moreQuotes`, "ほかにも引用があります")}
        </p>
      )}
      {others.length > 0 && (
        <p className="break-words text-[10px] text-muted-foreground">
          {text(
            `${PREFIX}.alsoSpans`,
            "ほかの場面にもまたがります：{{scenes}}",
            { scenes: others.join("、") },
          )}
        </p>
      )}
      <div className="flex flex-wrap gap-1">
        <StateChip
          label={text(`${PREFIX}.review.label`, "確認")}
          value={reviewStateText(item.reviewState, text)}
        />
        <StateChip
          label={text(`${PREFIX}.source.label`, "参照元")}
          value={sourceStateText(item.sourceState, text)}
        />
        <StateChip
          label={text(`${PREFIX}.chronicle.label`, "年表")}
          value={chronicleStateText(item.chronicleState, text)}
        />
      </div>
      {duplicate && <p className="break-words">{duplicate}</p>}
      {removed && (
        <p className="break-words text-muted-foreground">
          {describeRemoval(item, reapprovalText)}
          {whyNot ? `：${whyNot}` : ""}
        </p>
      )}
      {related && (
        <div className="break-words text-muted-foreground">
          <p>{related.head}</p>
          <ul className="list-disc pl-4">
            {related.reasons.map((reason, index) => (
              <li key={index}>{reason}</li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

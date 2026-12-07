import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { calendarFromRow, getProjectCalendar } from "@/features/chronicle/api";
import type { ChronicleCalendar } from "@/features/chronicle/chronicleTime";
import { AgentApprovalCardBody } from "./AgentApprovalCardBody";
import "./agentApprovalTranslations";
import {
  cardNeedsCalendar,
  headingKey,
  isDisplayableCard,
  isIncompleteCard,
} from "./agentApprovalCardModel";
import {
  useAgentApprovalCard,
  type AgentApprovalCardApi,
} from "./useAgentApprovalCard";

const KEY = "chat.agentApproval";

/** 暦を保存していない作品の既定（年表の画面と同じ）。 */
const DEFAULT_CALENDAR: ChronicleCalendar = {
  daysPerYear: 360,
  seasonBoundaries: [],
};

async function loadProjectCalendar(
  projectId: string,
): Promise<ChronicleCalendar> {
  const row = await getProjectCalendar(projectId);
  return row ? calendarFromRow(row) : DEFAULT_CALENDAR;
}

type CalendarState =
  | { readonly status: "loading" | "failed" }
  | { readonly status: "ready"; readonly calendar: ChronicleCalendar };

/** 読めない暦を既定の暦で代用しない（違う日付を承認させない）。 */
function useApprovalCalendar(projectId: string, needed: boolean) {
  const [state, setState] = useState<CalendarState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!needed) return;
    let disposed = false;
    setState({ status: "loading" });
    loadProjectCalendar(projectId).then(
      (calendar) => {
        if (!disposed) setState({ status: "ready", calendar });
      },
      () => {
        if (!disposed) setState({ status: "failed" });
      },
    );
    return () => {
      disposed = true;
    };
  }, [projectId, needed, attempt]);
  return { state, retry: () => setAttempt((value) => value + 1) };
}

export interface AgentApprovalCardProps {
  projectId: string;
  interactionId: string;
  api: AgentApprovalCardApi;
}

function Frame({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section
      className="mb-2 break-words rounded-md border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm text-foreground"
      data-testid="agent-approval-card"
      aria-label={label}
    >
      {children}
    </section>
  );
}

/**
 * AI の書き換えを作者が承認するカード。送るのは判断だけで、内容は
 * main が返したものを示す。画面の停止では呼び手がこの部品を外す。
 */
export default function AgentApprovalCard(props: AgentApprovalCardProps) {
  // 対象が変わったら作り直し、前の対象の内容を残さない。
  return (
    <ApprovalCard
      key={`${props.projectId}\0${props.interactionId}`}
      {...props}
    />
  );
}

function ApprovalCard({
  projectId,
  interactionId,
  api,
}: AgentApprovalCardProps) {
  const { t, i18n } = useTranslation();
  const { view, sending, sendFailed, answer, retry } = useAgentApprovalCard(
    projectId,
    interactionId,
    api,
  );
  const needsCalendar =
    view.kind === "awaiting" &&
    isDisplayableCard(view.card) &&
    cardNeedsCalendar(view.card);
  const calendar = useApprovalCalendar(projectId, needsCalendar);

  if (view.kind === "gone") return null;

  const note = (key: string) => (
    <Frame label={t(`${KEY}.label`)}>
      <div role="status">{t(`${KEY}.${key}`)}</div>
    </Frame>
  );
  const sendFailedNote = sendFailed && (
    <div className="mt-1 text-xs text-destructive" role="alert">
      {t(`${KEY}.sendFailed`)}
    </div>
  );
  const loadFailed = (onRetry: () => void, extra?: ReactNode) => (
    <Frame label={t(`${KEY}.label`)}>
      <div role="alert">{t(`${KEY}.loadFailed`)}</div>
      {/* 暦が読めないカードは拒否だけ送れる。その失敗もここで伝える。 */}
      {sendFailedNote}
      <div className="mt-2 flex justify-end gap-2">
        {extra}
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          {t("common.retry")}
        </Button>
      </div>
    </Frame>
  );

  switch (view.kind) {
    case "loading":
      return note("loading");
    case "loadFailed":
      return loadFailed(retry);
    case "answered":
      return note("answered");
    case "invalid":
      return note("invalid");
    case "closed":
      return note(view.state === "suspended" ? "interrupted" : view.state);
    case "awaiting":
      break;
  }

  const { card } = view;
  const reject = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={sending}
      onClick={() => void answer("rejected")}
    >
      {t(`${KEY}.reject`)}
    </Button>
  );

  const displayable = isDisplayableCard(card);
  if (needsCalendar && calendar.state.status !== "ready") {
    return calendar.state.status === "failed"
      ? loadFailed(calendar.retry, reject)
      : note("loading");
  }

  return (
    <Frame label={t(`${KEY}.label`)}>
      {displayable ? (
        <>
          <div className="font-medium">{t(headingKey(card))}</div>
          <AgentApprovalCardBody
            card={card}
            context={{
              t,
              lang: i18n.language?.startsWith("ja") ? "ja" : "en",
              toolName: card.toolName,
              calendar:
                calendar.state.status === "ready"
                  ? calendar.state.calendar
                  : null,
            }}
          />
        </>
      ) : (
        <div role="alert">
          {t(`${KEY}.${isIncompleteCard(card) ? "incomplete" : "unknownCard"}`)}
        </div>
      )}
      <div className="mt-2 text-xs text-muted-foreground">
        {t(`${KEY}.waiting`)}
      </div>
      {sendFailedNote}
      <div className="mt-2 flex justify-end gap-2">
        {reject}
        {displayable && (
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={sending}
            onClick={() => void answer("approved")}
          >
            {t(`${KEY}.approve`)}
          </Button>
        )}
      </div>
    </Frame>
  );
}

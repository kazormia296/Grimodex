import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentApprovalAnswerRequest,
  AgentApprovalAnswerResult,
  AgentApprovalCard,
  AgentApprovalChangedEvent,
  AgentApprovalClosedState,
  AgentApprovalGetRequest,
  AgentApprovalGetResult,
} from "@/../electron/shared/agentApprovalWire";
import type { ApprovalResolution } from "@/../electron/shared/agentRunTypes";

/**
 * カードが使う内部通信の口。呼び手は同じ object を渡し続ける
 * （変えると読み直しになる）。
 */
export interface AgentApprovalCardApi {
  get(request: AgentApprovalGetRequest): Promise<AgentApprovalGetResult>;
  answer(
    request: AgentApprovalAnswerRequest,
  ): Promise<AgentApprovalAnswerResult>;
  onChanged(listener: (event: AgentApprovalChangedEvent) => void): () => void;
}

export type AgentApprovalCardView =
  | { readonly kind: "loading" }
  | { readonly kind: "loadFailed" }
  | {
      readonly kind: "awaiting";
      readonly card: AgentApprovalCard;
      readonly expiresAt: string;
    }
  | { readonly kind: "answered" }
  | {
      readonly kind: "closed";
      readonly state: Exclude<AgentApprovalClosedState, "cancelled">;
    }
  | { readonly kind: "invalid" }
  | { readonly kind: "gone" };

/** 1 つの (projectId, interactionId) の間の状態。外れた後の結果は捨てる。 */
interface Session {
  disposed: boolean;
  /** 後の読みより古い結果を捨てるための番号。 */
  reads: number;
  /**
   * 回答に返事があった後は、閉じた状態を読むまで「回答待ち」を出し直さない。
   */
  locked: boolean;
  sending: boolean;
  /** 回答の呼び出しが失敗し、main が受けたかをまだ確かめていない。 */
  unconfirmed: boolean;
}

/**
 * 通知は届かないことがあるので、期限の少し後と、回答を受け取った少し後に、
 * それぞれ 1 回だけ読み直す。
 */
const EXPIRY_RECHECK_MARGIN_MS = 1000;
const ANSWER_RECHECK_MS = 5000;

export function useAgentApprovalCard(
  projectId: string,
  interactionId: string,
  api: AgentApprovalCardApi,
) {
  const [view, setView] = useState<AgentApprovalCardView>({ kind: "loading" });
  const [sending, setSending] = useState(false);
  const [sendFailed, setSendFailed] = useState(false);
  const sessionRef = useRef<Session | null>(null);

  const read = useCallback(
    async (session: Session) => {
      const ticket = ++session.reads;
      const stale = () => session.disposed || ticket !== session.reads;
      // 表示した後の読み直しの失敗では、出ている内容を変えない。ただし回答が
      // 届いたかを確かめている時は、回答待ちの表示を残せないので読み込めないにする。
      const failed = () => {
        const unconfirmed = session.unconfirmed;
        if (unconfirmed) setSending(false);
        setView((previous) =>
          previous.kind === "loading" ||
          (unconfirmed && previous.kind === "awaiting")
            ? { kind: "loadFailed" }
            : previous,
        );
      };
      const confirmed = () => {
        if (!session.unconfirmed) return false;
        session.unconfirmed = false;
        setSending(false);
        return true;
      };
      let result: AgentApprovalGetResult;
      try {
        result = await api.get({ projectId, interactionId });
      } catch {
        if (!stale()) failed();
        return;
      }
      if (stale()) return;
      if (result.kind === "awaiting") {
        if (session.locked) return;
        if (result.interactionId !== interactionId) return failed();
        // 回答待ちのままと読めて初めて、送れなかったと伝えて送り直しを許す。
        if (confirmed()) setSendFailed(true);
        setView({
          kind: "awaiting",
          card: result.card,
          expiresAt: result.expiresAt,
        });
        return;
      }
      confirmed();
      // 停止の取り消しと、main が覚えていない場合は何も出さない。
      if (result.kind !== "closed" || result.state === "cancelled") {
        setView({ kind: "gone" });
        return;
      }
      // 中断した回は、同じ interactionId で回答待ちに戻ることがある。
      session.locked = false;
      setSendFailed(false);
      setView({ kind: "closed", state: result.state });
    },
    [api, projectId, interactionId],
  );

  useEffect(() => {
    const session: Session = {
      disposed: false,
      reads: 0,
      locked: false,
      sending: false,
      unconfirmed: false,
    };
    sessionRef.current = session;
    setView({ kind: "loading" });
    setSending(false);
    setSendFailed(false);
    const unsubscribe = api.onChanged((event) => {
      if (
        event.projectId === projectId &&
        event.interactionId === interactionId
      )
        void read(session);
    });
    void read(session);
    return () => {
      session.disposed = true;
      unsubscribe();
    };
  }, [api, projectId, interactionId, read]);

  // 依存は期限の文字列と「回答済み」だけにする。読み直しで同じ値が返っても
  // timer を張り直さない。
  const expiresAt = view.kind === "awaiting" ? view.expiresAt : null;
  const answered = view.kind === "answered";
  useEffect(() => {
    let delay: number;
    if (answered) delay = ANSWER_RECHECK_MS;
    else {
      const at = expiresAt === null ? Number.NaN : Date.parse(expiresAt);
      if (Number.isNaN(at)) return;
      delay = Math.max(0, at - Date.now()) + EXPIRY_RECHECK_MARGIN_MS;
    }
    const timer = setTimeout(() => {
      const session = sessionRef.current;
      if (session && !session.disposed) void read(session);
    }, delay);
    return () => clearTimeout(timer);
  }, [expiresAt, answered, read]);

  const retry = useCallback(() => {
    const session = sessionRef.current;
    if (!session) return;
    setView({ kind: "loading" });
    void read(session);
  }, [read]);

  const answer = useCallback(
    async (decision: ApprovalResolution) => {
      const session = sessionRef.current;
      if (!session || session.disposed || session.sending || session.locked)
        return;
      session.sending = true;
      setSending(true);
      setSendFailed(false);
      try {
        const result = await api.answer({ projectId, interactionId, decision });
        if (session.disposed) return;
        // accepted は受け取っただけで、実行したかは分からない。unknown は
        // 待つ受け手が無く、mismatch はこの窓や作品のものでない。どの場合も
        // 状態は get で読む。
        session.locked = true;
        setView({ kind: result === "accepted" ? "answered" : "invalid" });
        void read(session);
      } catch {
        if (session.disposed) return;
        // main が受けたかは分からない。状態を読むまでボタンを戻さず、送れ
        // なかったとも言わない。出ている内容と期限の読み直しは残す。
        session.unconfirmed = true;
        void read(session);
      } finally {
        session.sending = false;
        if (!session.disposed && !session.unconfirmed) setSending(false);
      }
    },
    [api, projectId, interactionId, read],
  );

  return { view, sending, sendFailed, answer, retry };
}

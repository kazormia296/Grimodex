import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { CodexAppEventEnvelope } from "@/../electron/shared/codexAppProtocol";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { d2aFailureText } from "@/lib/d2aFailureText";
import { listen } from "@/lib/tauri";
import { isCurrentCodexTurn, useChatStore } from "./chatStore";
import { respondToCodexServerRequest } from "./codexAppApi";

export type CodexApproval = {
  envelope: CodexAppEventEnvelope;
  request: Extract<
    CodexAppEventEnvelope["event"],
    { type: "approval-requested" }
  >;
};

export function codexApprovalKey(approval: CodexApproval): string {
  const requestId = approval.request.requestId;
  return JSON.stringify([
    approval.envelope.projectId,
    approval.envelope.sessionId,
    approval.envelope.grimodexTurnId,
    typeof requestId,
    requestId,
  ]);
}

export function enqueueCodexApproval(
  current: CodexApproval[],
  approval: CodexApproval,
): CodexApproval[] {
  const key = codexApprovalKey(approval);
  return current.some((item) => codexApprovalKey(item) === key)
    ? current
    : [...current, approval];
}

export function removeCodexApproval(
  current: CodexApproval[],
  approval: CodexApproval,
): CodexApproval[] {
  const key = codexApprovalKey(approval);
  return current.filter((item) => codexApprovalKey(item) !== key);
}

export function removeCodexApprovalsForTurn(
  current: CodexApproval[],
  grimodexTurnId: string,
): CodexApproval[] {
  return current.filter(
    (item) => item.envelope.grimodexTurnId !== grimodexTurnId,
  );
}

function response(approval: CodexApproval, decision: "accept" | "decline") {
  const { projectId, sessionId, grimodexTurnId } = approval.envelope;
  return {
    projectId,
    sessionId,
    grimodexTurnId,
    requestId: approval.request.requestId,
    decision,
  };
}

export async function declineCodexApprovals(
  approvals: readonly CodexApproval[],
  respond: typeof respondToCodexServerRequest = respondToCodexServerRequest,
): Promise<void> {
  await Promise.allSettled(
    approvals.map((approval) => respond(response(approval, "decline"))),
  );
}

// Main の期限が正。こちらは未回答のカードを受信から最長 2 分で破棄する。
const CARD_LIFETIME_MS = 2 * 60 * 1000;

export function useCodexApprovals(
  activeProjectId: string | null,
  activeSessionId: string | null,
) {
  const projectId = activeProjectId ?? getCurrentProjectId();
  const [approvals, setApprovals] = useState<CodexApproval[]>([]);
  const pending = useRef(
    new Map<CodexApproval, ReturnType<typeof setTimeout>>(),
  );
  const answering = useRef(new WeakSet<CodexApproval>());
  const update = useCallback((next: CodexApproval[]) => {
    for (const [approval, timer] of pending.current) {
      if (next.includes(approval)) continue;
      clearTimeout(timer);
      pending.current.delete(approval);
    }
    setApprovals(next);
  }, []);

  useEffect(() => {
    const queue = pending.current;
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    const unsubscribe = useChatStore.subscribe(() => {
      if (!queue.size) return;
      const next = [...queue.keys()].filter(({ envelope }) =>
        isCurrentCodexTurn(envelope.sessionId, envelope.grimodexTurnId),
      );
      if (next.length !== queue.size) update(next);
    });
    void listen<unknown>("codex-app:event", (raw) => {
      if (
        cancelled ||
        typeof raw !== "object" ||
        raw === null ||
        Array.isArray(raw)
      )
        return;
      const envelope = raw as CodexAppEventEnvelope;
      if (
        envelope.projectId !== projectId ||
        typeof envelope.sessionId !== "string" ||
        typeof envelope.grimodexTurnId !== "string" ||
        typeof envelope.event !== "object" ||
        envelope.event === null
      )
        return;
      const { event, sessionId, grimodexTurnId } = envelope;
      if (event.type === "approval-requested") {
        if (
          event.kind !== "file-change" ||
          !isCurrentCodexTurn(sessionId, grimodexTurnId)
        )
          return;
        const approval = { envelope, request: event };
        const next = enqueueCodexApproval([...queue.keys()], approval);
        if (next.length === queue.size) return;
        queue.set(
          approval,
          setTimeout(() => {
            if (queue.has(approval))
              update(removeCodexApproval([...queue.keys()], approval));
          }, CARD_LIFETIME_MS),
        );
        setApprovals(next);
      } else if (
        event.type === "turn-completed" ||
        (event.type === "turn-error" && event.retryable !== true)
      ) {
        const next = removeCodexApprovalsForTurn(
          [...queue.keys()],
          grimodexTurnId,
        );
        if (next.length !== queue.size) update(next);
      }
    }).then((cleanup) => {
      if (cancelled) cleanup();
      else unlisten = cleanup;
    });
    const discard = () => {
      cancelled = true;
      unsubscribe();
      unlisten?.();
      const remaining = [...queue.keys()];
      update([]);
      void declineCodexApprovals(remaining);
    };
    window.addEventListener("pagehide", discard);
    return () => {
      window.removeEventListener("pagehide", discard);
      if (!cancelled) discard();
    };
  }, [projectId, update]);

  const codexApproval =
    approvals.find(
      ({ envelope }) =>
        envelope.projectId === projectId &&
        envelope.sessionId === activeSessionId,
    ) ?? null;
  const handleCodexApprovalDecision = async (
    decision: "accept" | "decline",
  ) => {
    if (
      !codexApproval ||
      answering.current.has(codexApproval) ||
      !pending.current.has(codexApproval)
    )
      return;
    const { sessionId, grimodexTurnId } = codexApproval.envelope;
    const current = useChatStore.getState();
    if (
      (current.activeProjectId ?? getCurrentProjectId()) !== projectId ||
      current.activeSessionId !== sessionId ||
      !isCurrentCodexTurn(sessionId, grimodexTurnId)
    )
      return;
    answering.current.add(codexApproval);
    try {
      await respondToCodexServerRequest(response(codexApproval, decision));
      if (pending.current.has(codexApproval)) {
        update(removeCodexApproval([...pending.current.keys()], codexApproval));
      }
    } catch (cause) {
      if (
        !pending.current.has(codexApproval) ||
        useChatStore.getState().activeSessionId !== sessionId
      )
        return;
      toast.error(
        d2aFailureText(
          cause,
          cause instanceof Error ? cause.message : String(cause),
        ),
      );
    } finally {
      answering.current.delete(codexApproval);
    }
  };
  return { codexApproval, handleCodexApprovalDecision };
}

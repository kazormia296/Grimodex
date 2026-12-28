import type {
  AgentApprovalBeginResult,
  AgentApprovalClosedState,
} from "../shared/agentApprovalWire.js";

const APPROVALS_PER_MESSAGE = 5;
const PENDING_PER_SENDER = 16;
export const AGENT_APPROVAL_OPEN_RUN_LIMIT = 64;
export const AGENT_APPROVAL_HELD_CALL_LIMIT = 512;
export const AGENT_APPROVAL_CLOSED_RUN_LIMIT = 256;

export interface AgentApprovalRunKey {
  readonly senderId: number;
  readonly operationId: string;
  readonly projectId: string;
}

export interface AgentApprovalCallKey {
  readonly senderId: number;
  readonly executionId: string;
  readonly toolCallId: string;
}

export type AgentApprovalRunCloseReason =
  | "stopped"
  | "interrupted"
  | "finished";
export type AgentApprovalOpen = (
  signal: AbortSignal,
) => Promise<AgentApprovalBeginResult>;

export interface AgentApprovalRunsChange {
  readonly senderId: number;
  readonly projectId: string;
  readonly interactionId: string;
}

interface RunRecord {
  readonly key: AgentApprovalRunKey;
  controller?: AbortController;
  closeReason?: AgentApprovalRunCloseReason;
  latest?: { interactionId: string; state: AgentApprovalClosedState };
  provisional?: boolean;
  settling?: Map<string, symbol>;
  attachedCalls?: Set<string>;
  pendingByMessage?: Map<string, number>;
  pending: number;
}

interface HeldCall {
  readonly run: RunRecord;
  readonly side: "renderer" | "main";
  readonly open?: AgentApprovalOpen;
  started: boolean;
  interactionId?: string;
  completion?: Promise<AgentApprovalBeginResult>;
  settled?: boolean;
}

interface AgentApprovalReservation {
  readonly signal: AbortSignal;
  hasBegun(): boolean;
  refuseLimit(): void;
  attach(
    interactionId: string,
    completion: Promise<AgentApprovalBeginResult>,
  ): boolean;
  release(): void;
}

const unavailable = { kind: "refused", reason: "unavailable" } as const;
const aborted = { kind: "aborted" } as const;

function runId({
  senderId,
  operationId,
  projectId,
}: AgentApprovalRunKey): string {
  return JSON.stringify([senderId, operationId, projectId]);
}

function callId({
  senderId,
  executionId,
  toolCallId,
}: AgentApprovalCallKey): string {
  return JSON.stringify([senderId, executionId, toolCallId]);
}

function resultState(
  result: AgentApprovalBeginResult,
  reason: AgentApprovalRunCloseReason | undefined,
): AgentApprovalClosedState | undefined {
  switch (result.kind) {
    case "approved":
    case "rejected":
    case "superseded":
      return result.kind;
    case "timeout":
      return "suspended";
    case "aborted":
      if (reason === "stopped") return "cancelled";
      if (reason === "interrupted") return "suspended";
      return undefined;
    case "refused":
      return undefined;
  }
}

export function createAgentApprovalRuns(options: {
  onChanged(change: AgentApprovalRunsChange): void;
}): {
  hold(
    run: AgentApprovalRunKey,
    call: { readonly executionId: string; readonly toolCallId: string },
    open: AgentApprovalOpen,
  ): boolean;
  holdForMain(
    run: AgentApprovalRunKey,
    call: { readonly executionId: string; readonly toolCallId: string },
    open: AgentApprovalOpen,
  ): boolean;
  reserve(
    run: AgentApprovalRunKey,
    call: { readonly executionId: string; readonly toolCallId: string },
  ): AgentApprovalReservation | null;
  acquireWait(
    call: AgentApprovalCallKey & {
      readonly chatMessageId: string;
      readonly run: { readonly chatSessionId?: string };
    },
  ): ((counted: boolean) => void) | null;
  begin(call: AgentApprovalCallKey): Promise<AgentApprovalBeginResult>;
  beginFromMain(call: AgentApprovalCallKey): Promise<AgentApprovalBeginResult>;
  opened(call: AgentApprovalCallKey & { readonly interactionId: string }): void;
  closedState(
    query: AgentApprovalRunsChange,
  ): AgentApprovalClosedState | undefined;
  /** 開いた承認の結果がまだ決まっていないか（持ち主の窓と作品に限る）。 */
  isUnsettled(query: AgentApprovalRunsChange): boolean;
  close(run: AgentApprovalRunKey, reason: AgentApprovalRunCloseReason): void;
  closeSender(senderId: number): void;
  closeAll(): void;
} {
  const openRuns = new Map<string, RunRecord>();
  const closedRuns = new Map<string, RunRecord>();
  const calls = new Map<string, HeldCall>();
  // 回をまたぐ回答数は、窓ごとに現在の会話だけを持つ。
  const answered = new Map<
    number,
    { projectId: string; chatSessionId?: string; counts: Map<string, number> }
  >();
  // 再開が成立せず begin が来ない場合も、拒否だけで待ちや回の枠を占めない。
  const refused = new Map<string, AgentApprovalRunKey>();
  // まとめて閉じる間に abort の listener が預けた回が、閉じ残らないようにする。
  let closingMany = false;

  function notify(
    { senderId, projectId }: AgentApprovalRunKey,
    interactionId: string,
  ): void {
    try {
      options.onChanged({ senderId, projectId, interactionId });
    } catch {
      // Notification delivery does not affect approval.
    }
  }

  function close(
    key: AgentApprovalRunKey,
    reason: AgentApprovalRunCloseReason,
  ): void {
    const id = runId(key);
    for (const [call, owner] of refused) {
      if (runId(owner) === id) refused.delete(call);
    }
    const record: RunRecord = openRuns.get(id) ??
      closedRuns.get(id) ?? { key: { ...key }, pending: 0 };
    // 最初の理由が残る。停止の後に届く自然な終わりの通知で、結果を失わない。
    if (record.closeReason !== undefined) return;
    record.closeReason = reason;
    delete record.attachedCalls;
    delete record.pendingByMessage;
    const { controller } = record;
    if (controller) {
      delete record.controller;
      controller.abort();
      for (const [heldId, call] of calls) {
        if (call.run === record && !call.started) calls.delete(heldId);
      }
      openRuns.delete(id);
    }
    closedRuns.set(id, record);
    if (closedRuns.size > AGENT_APPROVAL_CLOSED_RUN_LIMIT) {
      const oldest = closedRuns.keys().next();
      if (!oldest.done) closedRuns.delete(oldest.value);
    }
  }

  function closeMany(matches: (key: AgentApprovalRunKey) => boolean): void {
    const wasClosingMany = closingMany;
    closingMany = true;
    try {
      for (const [call, owner] of refused) {
        if (matches(owner)) refused.delete(call);
      }
      for (const { key } of [...openRuns.values()]) {
        if (matches(key)) close(key, "interrupted");
      }
    } finally {
      closingMany = wasClosingMany;
    }
  }

  function admit(
    side: HeldCall["side"],
    key: AgentApprovalRunKey,
    call: Omit<AgentApprovalCallKey, "senderId">,
    open?: AgentApprovalOpen,
  ) {
    const id = runId(key);
    const heldId = callId({ ...call, senderId: key.senderId });
    let run = openRuns.get(id);
    if (
      closingMany ||
      run?.closeReason !== undefined ||
      closedRuns.has(id) ||
      calls.has(heldId) ||
      (!open && run?.attachedCalls?.has(heldId)) ||
      calls.size >= AGENT_APPROVAL_HELD_CALL_LIMIT
    ) {
      return null;
    }
    if (!run) {
      if (openRuns.size >= AGENT_APPROVAL_OPEN_RUN_LIMIT) return null;
      run = {
        key: { ...key },
        controller: new AbortController(),
        pending: 0,
        provisional: open === undefined,
      };
      openRuns.set(id, run);
    }
    if (open) run.provisional = false;
    const entry: HeldCall = { run, side, open, started: false };
    refused.delete(heldId);
    calls.set(heldId, entry);
    return { id, heldId, entry, run };
  }

  function recordResult(
    run: RunRecord,
    interactionId: string,
    result: AgentApprovalBeginResult,
  ): void {
    const state = resultState(result, run.closeReason);
    if (state !== undefined) run.latest = { interactionId, state };
    notify(run.key, interactionId);
  }

  async function begin(
    key: AgentApprovalCallKey,
    side: HeldCall["side"],
  ): Promise<AgentApprovalBeginResult> {
    const id = callId(key);
    const call = calls.get(id);
    if (!call && side === "renderer" && !closingMany && refused.delete(id))
      return { kind: "refused", reason: "too_many_approvals" };
    const signal = call?.run.controller?.signal;
    // まとめて閉じる間は、まだ閉じていない回の開始も通さない。
    if (!call || call.side !== side || call.started || !signal || closingMany) {
      return unavailable;
    }
    const { completion, run } = call;
    if (completion) {
      call.started = true;
      if (!call.settled && call.interactionId !== undefined) {
        notify(run.key, call.interactionId);
      }
      try {
        const result = await completion;
        return result.kind === "approved" && signal.aborted ? aborted : result;
      } finally {
        calls.delete(id);
      }
    }
    if (!call.open) return unavailable;
    call.started = true;
    let result: AgentApprovalBeginResult;
    try {
      result = await call.open(signal);
    } catch {
      result = signal.aborted
        ? { kind: "aborted" }
        : { kind: "refused", reason: "unavailable" };
    } finally {
      calls.delete(id);
    }
    const interactionId =
      call.interactionId ??
      (result.kind === "approved" ? result.interactionId : undefined);
    if (result.kind === "approved" && signal.aborted)
      result = { kind: "aborted" };
    if (interactionId !== undefined) {
      recordResult(run, interactionId, result);
    }
    return result.kind === "approved" && signal.aborted
      ? { kind: "aborted" }
      : result;
  }

  return {
    acquireWait(call) {
      const run = calls.get(callId(call))?.run;
      if (!run || run.closeReason || closingMany) return null;
      const { senderId, chatMessageId } = call;
      const { projectId } = run.key;
      const { chatSessionId } = call.run;
      let conversation = answered.get(senderId);
      if (
        conversation?.projectId !== projectId ||
        conversation.chatSessionId !== chatSessionId
      ) {
        conversation = { projectId, chatSessionId, counts: new Map() };
        answered.set(senderId, conversation);
      }
      const { counts } = conversation;
      const message = JSON.stringify([chatSessionId, chatMessageId]);
      let pending = 0;
      let requested = counts.get(chatMessageId) ?? 0;
      // 決着前の枠だけは、今も開いている回から数える。
      for (const other of openRuns.values()) {
        if (other.key.senderId !== senderId || other.closeReason) continue;
        pending += other.pending;
        if (other.key.projectId === projectId)
          requested += other.pendingByMessage?.get(message) ?? 0;
      }
      if (pending >= PENDING_PER_SENDER || requested >= APPROVALS_PER_MESSAGE)
        return null;
      const requests = (run.pendingByMessage ??= new Map());
      requests.set(message, (requests.get(message) ?? 0) + 1);
      run.pending++;
      let released = false;
      return (counted) => {
        if (released) return;
        released = true;
        run.pending--;
        const remaining = requests.get(message)! - 1;
        if (remaining) requests.set(message, remaining);
        else requests.delete(message);
        if (counted)
          counts.set(chatMessageId, (counts.get(chatMessageId) ?? 0) + 1);
      };
    },
    hold(key, call, open) {
      return admit("renderer", key, call, open) !== null;
    },
    holdForMain(key, call, open) {
      return admit("main", key, call, open) !== null;
    },
    reserve(key, call) {
      const slot = admit("renderer", key, call);
      const runSignal = slot?.run.controller?.signal;
      if (!slot || !runSignal) return null;
      const { id, heldId, entry, run } = slot;
      const rollback = new AbortController();
      const signal = AbortSignal.any([runSignal, rollback.signal]);

      return {
        signal,
        hasBegun: () => entry.started,
        refuseLimit() {
          if (calls.get(heldId) !== entry || signal.aborted || closingMany)
            return;
          refused.set(heldId, run.key);
          if (refused.size > AGENT_APPROVAL_HELD_CALL_LIMIT) {
            const oldest = refused.keys().next();
            if (!oldest.done) refused.delete(oldest.value);
          }
        },
        attach(interactionId, completion) {
          if (
            calls.get(heldId) !== entry ||
            entry.completion ||
            signal.aborted ||
            closingMany
          ) {
            void completion.catch(() => undefined);
            return false;
          }
          run.provisional = false;
          (run.attachedCalls ??= new Set()).add(heldId);
          entry.interactionId = interactionId;
          // 古い閉じた状態と、遅れて届く旧交換の決着で、新しい待ちを落とさない。
          for (const records of [openRuns, closedRuns]) {
            for (const record of records.values()) {
              if (
                record.key.senderId !== run.key.senderId ||
                record.key.projectId !== run.key.projectId
              )
                continue;
              if (record.latest?.interactionId === interactionId) {
                delete record.latest;
              }
              record.settling?.delete(interactionId);
            }
          }
          const ticket = Symbol();
          const settling = (run.settling ??= new Map());
          settling.set(interactionId, ticket);
          const settle = (outcome: AgentApprovalBeginResult) => {
            const result =
              outcome.kind === "approved" && signal.aborted ? aborted : outcome;
            entry.settled = true;
            if (settling.get(interactionId) === ticket) {
              settling.delete(interactionId);
              recordResult(run, interactionId, result);
            } else {
              notify(run.key, interactionId);
            }
            return result;
          };
          entry.completion = completion.then(settle, () =>
            settle(signal.aborted ? aborted : unavailable),
          );
          return true;
        },
        release() {
          if (calls.get(heldId) !== entry || entry.completion) return;
          calls.delete(heldId);
          if (
            run.provisional &&
            run.closeReason === undefined &&
            ![...calls.values()].some((other) => other.run === run)
          ) {
            openRuns.delete(id);
          }
          rollback.abort();
        },
      };
    },
    begin: (key) => begin(key, "renderer"),
    beginFromMain: (key) => begin(key, "main"),
    opened(key) {
      const call = calls.get(callId(key));
      if (!call?.started || !call.open) return;
      call.interactionId = key.interactionId;
      notify(call.run.key, key.interactionId);
    },
    closedState({ senderId, projectId, interactionId }) {
      for (const runs of [openRuns, closedRuns]) {
        for (const { key, latest } of runs.values()) {
          if (
            key.senderId === senderId &&
            key.projectId === projectId &&
            latest?.interactionId === interactionId
          ) {
            return latest.state;
          }
        }
      }
      return undefined;
    },
    isUnsettled({ senderId, projectId, interactionId }) {
      // 従来の預かりは begin の finally で外れるので、どの結末でも残らない。
      // 出し直した待ちは begin の前に決着し、結果だけを預かることがある。
      for (const {
        run,
        interactionId: openedId,
        started,
        settled,
      } of calls.values()) {
        if (
          started &&
          !settled &&
          openedId === interactionId &&
          run.key.senderId === senderId &&
          run.key.projectId === projectId
        ) {
          return true;
        }
      }
      return false;
    },
    close,
    closeSender(senderId) {
      answered.delete(senderId);
      closeMany((key) => key.senderId === senderId);
    },
    closeAll() {
      answered.clear();
      closeMany(() => true);
    },
  };
}

import type { AgentRunNotifyRequest } from "../shared/agentRunLifecycleWire.js";
import type { AgentRunTerminalReason } from "../shared/agentRunTypes.js";
import type { createAgentRunRecorder } from "./agentRunRecorder.js";
import type { AgentRunState } from "./agentRunRecorderPort.js";
import type { MainAgentAmbiguousCause } from "./mastra/agentAuditSink.js";

export const MASTRA_WRITE_REFUSED =
  "書換えができない（この回は記録できないため）";
export const MASTRA_WRITE_REFUSED_SUMMARY =
  "この返事の記録を作れないため、作品への書き込みを行いませんでした。";
export const MASTRA_REGISTERED_TURN_FAILED =
  "MASTRA_AGENT_TURN_FAILED: the turn failed after registration";

interface RunKey {
  senderId: number;
  operationId: string;
}

type Closing = Promise<AgentRunState | undefined>;
const closedStatuses = new Set<AgentRunState["status"]>([
  "interrupted",
  "completed",
  "failed",
  "cancelled",
  "discarded",
]);
// The legacy route checks the operation, independently of the turn's attachment.
const registered = new Map<string, Closing | null>();
const memorySaves = new Map<string, "pending" | "failed">();
const operationKey = ({ senderId, operationId }: RunKey) =>
  JSON.stringify([senderId, operationId]);

export function registerMastraRun(key: RunKey, usesMemory = false): void {
  const id = operationKey(key);
  if (registered.has(id)) return;
  registered.set(id, null);
  if (usesMemory) memorySaves.set(id, "pending");
}

// These Native targets all set status=completed, even when the reply was truncated.
export function mastraTerminalTarget(
  key: RunKey,
  target: AgentRunTerminalReason,
) {
  if (
    target !== "completed" &&
    target !== "limit_tokens" &&
    target !== "output_truncated" &&
    target !== "context_window_exceeded"
  )
    return target;
  const saves = memorySaves.get(operationKey(key));
  if (saves === "pending") throw new Error("MASTRA_MEMORY_SAVE_PENDING");
  return saves === "failed" ? "record_failed" : target;
}

export function isMastraRunRegistered(key: RunKey): boolean {
  return registered.has(operationKey(key));
}

interface ReturnedKey extends RunKey {
  projectId: string;
  chatSessionId: string;
}

type Navigation = { isMainFrame?: boolean; isSameDocument?: boolean };
interface SenderContext {
  sender: {
    on(
      event: "destroyed" | "render-process-gone",
      listener: () => void,
    ): unknown;
    on(
      event: "did-start-navigation",
      listener: (details?: Navigation) => void,
    ): unknown;
    removeListener(
      event: string,
      listener: (details?: Navigation) => void,
    ): unknown;
  };
  win: {
    on(event: "closed", listener: () => void): unknown;
    removeListener(event: "closed", listener: () => void): unknown;
  } | null;
}

export function listenForSenderExit(
  { sender, win }: SenderContext,
  gone: () => void,
) {
  const navigate = (details?: Navigation) => {
    if (details?.isMainFrame !== false && !details?.isSameDocument) gone();
  };
  sender.on("destroyed", gone);
  sender.on("render-process-gone", gone);
  sender.on("did-start-navigation", navigate);
  win?.on("closed", gone);
  return () => {
    sender.removeListener("destroyed", gone);
    sender.removeListener("render-process-gone", gone);
    sender.removeListener("did-start-navigation", navigate);
    win?.removeListener("closed", gone);
  };
}

export interface MastraCloseTarget {
  forcedCause: MainAgentAmbiguousCause | null;
  quitting: boolean;
  reason: AgentRunTerminalReason;
}

// 読取専用の継続は画面の保存だけを待つ。永続 Run の登録・中断・閉じ直しはしない。
interface ReadOnlySave {
  identity: unknown;
  profile: { isIssuedCallerIdentity(identity: unknown): boolean };
  assistantMessageId: string;
  finalizing?: boolean;
}

// 返却しなかった回も、閉じた証拠を得るまでは鍵と元の終端だけを残す。
const returned = new Map<
  string,
  ReturnedKey & { close?: MastraCloseTarget; readOnlySave?: ReadOnlySave }
>();
const watches = new Map<number, { ids: Set<string>; unwatch(): void }>();

export function rememberMastraClose(
  { senderId, operationId, projectId, chatSessionId }: ReturnedKey,
  close: MastraCloseTarget,
) {
  const id = operationKey({ senderId, operationId });
  if (registered.has(id))
    returned.set(id, {
      senderId,
      operationId,
      projectId,
      chatSessionId,
      close,
    });
}

export function isMastraRunSaving(key: RunKey): boolean {
  return watches.get(key.senderId)?.ids.has(operationKey(key)) === true;
}

export function returnedMastraRuns({
  projectId,
  chatSessionId,
}: Pick<ReturnedKey, "projectId" | "chatSessionId">) {
  return [...returned.values()].filter(
    (row) => row.projectId === projectId && row.chatSessionId === chatSessionId,
  );
}

export function watchReturnedMastraRun(
  { senderId, operationId, projectId, chatSessionId }: ReturnedKey,
  context: SenderContext,
  interrupt: (key: RunKey & { projectId: string }) => void,
  memorySaveFailed = false,
  readOnlySave?: ReadOnlySave,
): void {
  const id = operationKey({ senderId, operationId });
  if (!registered.has(id) && !readOnlySave) return;
  if (memorySaveFailed) memorySaves.set(id, "failed");
  else memorySaves.delete(id);
  returned.set(id, {
    senderId,
    operationId,
    projectId,
    chatSessionId,
    ...(readOnlySave && { readOnlySave }),
  });
  const current = watches.get(senderId);
  if (current) {
    current.ids.add(id);
    return;
  }
  const ids = new Set([id]);
  const unwatch = listenForSenderExit(context, () => {
    if (watches.get(senderId)?.ids !== ids) return;
    watches.delete(senderId);
    unwatch();
    for (const rowId of ids) {
      const row = returned.get(rowId);
      if (row?.readOnlySave) returned.delete(rowId);
      else if (row)
        interrupt({
          senderId,
          operationId: row.operationId,
          projectId: row.projectId,
        });
    }
  });
  watches.set(senderId, { ids, unwatch });
}

export function notifyReadOnlyMastraSave(
  key: RunKey,
  identity: unknown,
  request: AgentRunNotifyRequest,
): "recorded" | "unrecorded" | undefined {
  const row = returned.get(operationKey(key));
  if (!row?.readOnlySave) return;
  const save = row.readOnlySave;
  if (save.identity !== identity || row.projectId !== request.projectId)
    return "unrecorded";
  if (request.event === "finalizing") {
    if (request.assistantMessageId !== save.assistantMessageId)
      return "unrecorded";
    save.finalizing = true;
  } else if (
    request.event === "closed" ||
    (request.event === "finalized" && save.finalizing)
  ) {
    forgetMastraRun(key);
  } else return "unrecorded";
  return "recorded";
}

export function forgetStaleReadOnlyMastraSaves(): void {
  for (const row of returned.values()) {
    const save = row.readOnlySave;
    if (save && !save.profile.isIssuedCallerIdentity(save.identity))
      forgetMastraRun(row);
  }
}

export function forgetReturnedMastraRun(key: RunKey): void {
  const id = operationKey(key);
  // 作業場が替われば閉じ直せないが、未確定の操作に旧経路の許可は出さない。
  if (returned.get(id)?.close) returned.delete(id);
  else if (returned.has(id)) forgetMastraRun(key);
}

export function forgetMastraRun(key: RunKey): void {
  const id = operationKey(key);
  registered.delete(id);
  memorySaves.delete(id);
  if (!returned.delete(id)) return;
  const watch = watches.get(key.senderId);
  if (watch?.ids.delete(id) && !watch.ids.size) {
    watches.delete(key.senderId);
    watch.unwatch();
  }
}

export function closeRegistered(
  key: RunKey,
  interrupt: () => Closing,
): Closing {
  const id = operationKey(key);
  const current = registered.get(id);
  if (current === undefined) return Promise.resolve(undefined);
  if (current) return current;
  const closing = Promise.resolve()
    .then(interrupt)
    .then(
      (state) => {
        if (registered.get(id) !== closing) return state;
        if (state && closedStatuses.has(state.status)) forgetMastraRun(key);
        else registered.set(id, null);
        return state;
      },
      (error: unknown) => {
        if (registered.get(id) !== closing) throw error;
        if (
          error instanceof Error &&
          error.message.includes("AGENT_RUN_TERMINAL")
        )
          forgetMastraRun(key);
        else registered.set(id, null);
        throw error;
      },
    );
  registered.set(id, closing);
  return closing;
}

/** The caller may already have received the abort while start was pending. */
export async function interruptAfterMastraStart(
  key: RunKey & { projectId: string },
  cause: MainAgentAmbiguousCause,
  quitting: boolean,
  recorder: Pick<ReturnType<typeof createAgentRunRecorder>, "interrupt">,
  log: (level: "warn", message: string) => void,
): Promise<void> {
  const reasons = {
    "workspace-switch": "workspace_switched",
    "sender-gone": quitting ? "app_shutdown" : "renderer_lost",
    restricted: "profile_switched",
    quit: "app_shutdown",
  } as const;
  try {
    if (cause === "unknown") throw new Error("MASTRA_RUN_UNKNOWN_ABORT");
    await closeRegistered(key, () => recorder.interrupt(key, reasons[cause]));
  } catch (error) {
    log("warn", "MASTRA_RUN_INTERRUPT_FAILED");
    throw error;
  }
}

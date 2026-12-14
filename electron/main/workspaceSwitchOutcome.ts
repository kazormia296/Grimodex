import type { Envelope } from "../shared/ipcContract.js";
import type { MainWorkspaceSwitch } from "./panelWorkspaceFollow.js";
import {
  parseWorkspaceRestoreOutcome,
  type WorkspaceRestoreLifecycleSnapshot,
} from "../shared/workspaceRestoreOutcome.js";

type WorkspaceSwitchOutcome = "retired" | "intact" | "unknown";
type Before = { bindingToken: string | null };
type ReadSnapshot = () => Promise<
  WorkspaceRestoreLifecycleSnapshot | undefined
>;

const WORKSPACE_SWITCH_SNAPSHOT_DEADLINE_MS = 5_000;
export const TIMED_OUT = Symbol("timed out");

export async function raceDeadline<T>(
  work: Promise<T>,
  ms: number,
): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function readWorkspaceSwitchSnapshot(readSnapshot: ReadSnapshot) {
  try {
    const snapshot = await raceDeadline(
      readSnapshot(),
      WORKSPACE_SWITCH_SNAPSHOT_DEADLINE_MS,
    );
    if (snapshot !== TIMED_OUT) return snapshot;
  } catch {
    // An unreadable snapshot leaves the outcome unknown.
  }
}

/** liveOwner は登録窓・WebContents・主文書世代ごとに固定の実体。消滅・不明時は null。 */
export async function prepareUnsettledSaveRefusal(
  read: ReadSnapshot,
  liveOwner: () => object | null,
  generation: () => number,
) {
  const owner = liveOwner();
  const attempt = generation();
  const readyToken = (view: Awaited<ReturnType<ReadSnapshot>>) => {
    if (!owner || liveOwner() !== owner || generation() !== attempt) return;
    if (view?.status === "ready" && view.activation === "ready")
      return view.bindingToken;
  };
  const bindingToken = readyToken(await readWorkspaceSwitchSnapshot(read));
  return async (
    mainSwitch: MainWorkspaceSwitch,
    command: Parameters<typeof classifyWorkspaceSwitchOutcome>[0]["command"],
    path: unknown,
  ): Promise<Envelope> => {
    const code = "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE";
    const errorInfo = {
      code,
      message: code,
      outcome: "failed",
      retryable: false,
    } as const;
    const envelope = { ok: false, error: code, errorInfo } as const;
    await mainSwitch.settle({ command, path, envelope });
    const after = readyToken(await readWorkspaceSwitchSnapshot(read));
    if (!bindingToken || after !== bindingToken) return envelope;
    return {
      ...envelope,
      errorInfo: { ...errorInfo, details: { bindingToken } },
    };
  };
}

export function classifyFromSnapshot(
  snapshot: WorkspaceRestoreLifecycleSnapshot | undefined,
  before: Before,
): WorkspaceSwitchOutcome {
  if (!snapshot) return "unknown";
  const { status, bindingToken } = snapshot;
  if (status === "recovery-required" || status === "closed") return "retired";
  if (
    status === "ready" &&
    typeof bindingToken === "string" &&
    bindingToken !== ""
  ) {
    return bindingToken === before.bindingToken ? "intact" : "retired";
  }
  return "unknown";
}

function classifyOpenResult(payload: unknown): WorkspaceSwitchOutcome {
  const value =
    typeof payload === "string" ? (JSON.parse(payload) as unknown) : payload;
  if (value === null || typeof value !== "object") return "unknown";
  const result = value as Record<string, unknown>;
  if (result.status === "recovery-required" || result.status === "safe-mode") {
    return "retired";
  }

  // Mirrors the payload checks in profileEgress.ts observeWorkspaceOpenResult.
  if (result.status !== "ready" && result.status !== "migrated")
    return "unknown";
  const snapshot = result.lifecycle;
  if (snapshot === null || typeof snapshot !== "object") return "unknown";
  const lifecycle = snapshot as Record<string, unknown>;
  if (
    lifecycle.schemaVersion !== 1 ||
    !Number.isSafeInteger(lifecycle.revision) ||
    (lifecycle.revision as number) < 0 ||
    lifecycle.status !== "ready" ||
    lifecycle.activation !== "ready" ||
    typeof lifecycle.bindingToken !== "string" ||
    lifecycle.bindingToken.trim() === ""
  ) {
    return "unknown";
  }
  return "retired";
}

export async function classifyWorkspaceSwitchOutcome({
  command,
  envelope,
  before,
  readSnapshot,
}: {
  command: "open_workspace" | "restore_backup" | "restore_recovery_candidate";
  envelope: Envelope;
  before: Before;
  readSnapshot: ReadSnapshot;
}): Promise<WorkspaceSwitchOutcome> {
  try {
    if (envelope.ok && command === "open_workspace") {
      const outcome = classifyOpenResult(envelope.value);
      if (outcome !== "unknown") return outcome;
    }
    if (envelope.ok && command === "restore_backup") {
      switch (parseWorkspaceRestoreOutcome(envelope.value).status) {
        case "not-admitted":
        case "unchanged":
          break;
        case "activated":
        case "restored":
        case "recovery-required":
        case "closed":
          return "retired";
      }
    }
  } catch {
    // An unreadable result leaves the lifecycle snapshot as the only evidence.
  }

  return classifyFromSnapshot(
    await readWorkspaceSwitchSnapshot(readSnapshot),
    before,
  );
}

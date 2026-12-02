import type { AgentRunLifecycle } from "./agentRunLifecycleRoute.js";
import {
  classifyFromSnapshot,
  type classifyWorkspaceSwitchOutcome,
  raceDeadline,
  readWorkspaceSwitchSnapshot,
  TIMED_OUT,
} from "./workspaceSwitchOutcome.js";

type OutcomeInput = Parameters<typeof classifyWorkspaceSwitchOutcome>[0];
type Outcome = Awaited<ReturnType<typeof classifyWorkspaceSwitchOutcome>>;
type SwitchLease = Awaited<
  ReturnType<AgentRunLifecycle["recorder"]["beginSwitch"]>
>;
type HeldLease = {
  before: OutcomeInput["before"];
  release(retired: boolean): Promise<boolean>;
};

export type WorkspaceSwitchCommand = OutcomeInput["command"];

export interface AgentRunSwitchHandle {
  readonly command: WorkspaceSwitchCommand;
  readonly before: OutcomeInput["before"];
  readonly readSnapshot: OutcomeInput["readSnapshot"];
  settle(outcome: Outcome, command: WorkspaceSwitchCommand): Promise<void>;
  abort(): Promise<void>;
}

const AGENT_RUN_SWITCH_LEASE_DEADLINE_MS = 5_000;
const AGENT_RUN_SWITCH_RESUME_DEADLINE_MS = 5_000;

export function createAgentRunSwitchCoordinator(
  getLifecycle: () => AgentRunLifecycle | undefined,
) {
  const held = new Set<HeldLease>();
  let active: Promise<void> | undefined;

  return {
    async begin(
      command: WorkspaceSwitchCommand,
      onWithoutLease?: (handle: AgentRunSwitchHandle) => void,
    ): Promise<AgentRunSwitchHandle | undefined> {
      const lifecycle = getLifecycle();
      const switching = lifecycle?.switching;
      if (!lifecycle || !switching) return;
      const { recorder } = lifecycle;
      const { recovery } = switching;
      const leaseDeadlineMs =
        switching.leaseDeadlineMs ?? AGENT_RUN_SWITCH_LEASE_DEADLINE_MS;
      const waitUntil = performance.now() + leaseDeadlineMs;
      while (active) {
        const remaining = waitUntil - performance.now();
        if (
          remaining <= 0 ||
          (await raceDeadline(active, remaining)) === TIMED_OUT
        ) {
          console.warn("AGENT_RUN_SWITCH_WAIT_TIMEOUT");
          return;
        }
      }

      let signalDone!: () => void;
      const done = new Promise<void>((resolve) => {
        signalDone = resolve;
      });
      active = done;
      function finish() {
        if (active === done) active = undefined;
        signalDone();
      }
      let handedOff = false;

      // Undefined while acquiring, null once the lease is consumed or acquisition failed.
      let lease: SwitchLease | null | undefined;
      let releaseDirection: boolean | undefined;
      let settled = false;

      async function release(retired: boolean) {
        releaseDirection = retired;
        if (lease === undefined) return false;
        if (lease !== null) {
          const acquired = lease;
          lease = null;
          try {
            const result = await raceDeadline(
              acquired.resume(retired),
              AGENT_RUN_SWITCH_RESUME_DEADLINE_MS,
            );
            if (result === TIMED_OUT)
              console.warn("AGENT_RUN_SWITCH_RESUME_TIMEOUT");
          } catch {
            console.warn("AGENT_RUN_SWITCH_RESUME_FAILED");
          }
        }
        return retired;
      }

      async function recover() {
        if (!recovery) return;
        try {
          const result = await raceDeadline(
            recorder.recoverWorkspace({
              minActivityAgeSecs: recovery.minActivityAgeSecs,
            }),
            recovery.deadlineMs,
          );
          if (result === TIMED_OUT)
            console.warn("AGENT_RUN_SWITCH_RECOVERY_TIMEOUT");
          else if (result.kind === "skipped")
            console.warn("AGENT_RUN_SWITCH_RECOVERY_SKIPPED");
        } catch {
          console.warn("AGENT_RUN_SWITCH_RECOVERY_FAILED");
        }
      }

      try {
        const before = { bindingToken: switching.currentBindingToken() };
        const readSnapshot = () => switching.readLifecycleSnapshot();
        const entry: HeldLease = { before, release };

        async function settle(outcome: Outcome | "aborted") {
          if (settled) return;
          settled = true;
          try {
            if (outcome === "unknown") {
              if (lease !== null) held.add(entry);
              return;
            }

            const releases = [release(outcome === "retired")];
            if (outcome !== "aborted" && held.size > 0) {
              const snapshot = await readWorkspaceSwitchSnapshot(readSnapshot);
              for (const heldLease of held) {
                const heldOutcome = classifyFromSnapshot(
                  snapshot,
                  heldLease.before,
                );
                if (heldOutcome === "unknown") continue;
                held.delete(heldLease);
                releases.push(heldLease.release(heldOutcome === "retired"));
              }
            }
            if ((await Promise.all(releases)).some(Boolean)) await recover();
          } finally {
            finish();
          }
        }

        const handle: AgentRunSwitchHandle = {
          command,
          before,
          readSnapshot,
          settle,
          abort: () => settle("aborted"),
        };
        const acquisition = Promise.resolve()
          .then(() => recorder.beginSwitch("workspace_switched"))
          .then(
            async (acquired) => {
              if (acquired.unsettled.length > 0) {
                console.warn(
                  "AGENT_RUN_SWITCH_UNSETTLED",
                  acquired.unsettled.length,
                );
              }
              lease = acquired;
              if (
                releaseDirection !== undefined &&
                (await release(releaseDirection))
              )
                await recover();
              return true;
            },
            async () => {
              lease = null;
              held.delete(entry);
              console.warn("AGENT_RUN_SWITCH_BEGIN_FAILED");
              if (releaseDirection === true) await recover();
              return false;
            },
          );
        const result = await raceDeadline(acquisition, leaseDeadlineMs);
        if (result === true) {
          handedOff = true;
          return handle;
        }
        if (result === TIMED_OUT)
          console.warn("AGENT_RUN_SWITCH_BEGIN_TIMEOUT");
        // The invoking switch still owns classification without a lease in hand.
        try {
          if (onWithoutLease) {
            onWithoutLease(handle);
            handedOff = true;
          }
        } finally {
          if (!handedOff && result === TIMED_OUT) await settle("unknown");
        }
      } catch {
        console.warn("AGENT_RUN_SWITCH_BEGIN_FAILED");
      } finally {
        if (!handedOff) finish();
      }
    },
  };
}

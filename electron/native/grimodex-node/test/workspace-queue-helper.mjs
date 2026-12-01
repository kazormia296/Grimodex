import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";

// Give the real workspace lifecycle an opportunity to Open while N-API creates
// the operation's Promise. This exercises the JS-call admission boundary.
export async function assertQueuedWorkspaceRefusal(backend, target, operation) {
  const sourceBinding = backend.getNarrativeMaintenanceWorkspaceBinding();
  assert.ok(sourceBinding);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let opening;
  let hookError;
  let entered = false;
  let sawTarget = false;
  const hook = createHook({
    init(_id, type) {
      if (type !== "PROMISE" || entered) return;
      entered = true;
      // napi-rs creates its JS Promise before it puts the future on Tokio.
      // Open uses Native workers, so it can publish the target while the
      // originating JS call is still paused in Promise creation.
      hook.disable();
      try {
        opening = backend.openWorkspace(target);
        const until = performance.now() + 10_000;
        while (performance.now() < until) {
          const current = backend.getNarrativeMaintenanceWorkspaceBinding();
          if (current && current !== sourceBinding) {
            sawTarget = true;
            break;
          }
          Atomics.wait(pause, 0, 0, 1);
        }
      } catch (error) {
        // Throwing from an async hook terminates the Node test process.
        hookError = error;
      }
    },
  });

  let pending;
  hook.enable();
  try {
    pending = operation();
  } finally {
    hook.disable();
  }
  const [result, opened] = await Promise.allSettled([pending, opening]);
  assert.ifError(hookError);
  assert.ok(
    sawTarget,
    "Native must publish the target before the queued operation runs",
  );
  assert.equal(opened.status, "fulfilled");
  assert.equal(result.status, "rejected");
  assert.match(result.reason.message, /WORKSPACE_SWITCHING/u);
}

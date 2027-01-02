import { AsyncLocalStorage } from "node:async_hooks";
import { Module } from "node:module";
import path from "node:path";

// 本測定の main だけで、製品が遅延ロードした実物を包む。先読みせず、製品の env 固定と require の順序を保つ。
export function installMastraObservation(
  ipcMain,
  main,
  modules = Module.prototype,
) {
  const bundle = path.join(path.dirname(main), "mastra-agent.cjs");
  const current = new AsyncLocalStorage();
  const require = modules.require;
  modules.require = function (file, ...args) {
    const runtime = require.call(this, file, ...args);
    if (file !== bundle || typeof runtime.runRoundTrip !== "function")
      return runtime;
    return {
      ...runtime,
      async runRoundTrip(input) {
        const call = current.getStore();
        if (!call || input.mode !== "generate")
          return runtime.runRoundTrip(input);
        // 観測できるのは往復内の send だけ。同じ IPC で往復の外から直送した分は数えられない。
        call.started++;
        try {
          return await runtime.runRoundTrip({
            ...input,
            send(...args) {
              call.sent++;
              return input.send(...args);
            },
          });
        } finally {
          // Native の通信失敗も送信 1 回。再送は別の IPC で数える。
          call.finished++;
        }
      },
    };
  };

  let verified = 0;
  let failed = false;
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => {
    if (channel !== "grim:invoke") return handle(channel, listener);
    return handle(channel, async (event, command, ...args) => {
      if (command !== "send_chat_message")
        return listener(event, command, ...args);
      if (failed) throw new Error("[artifact] MASTRA_COUNT_MISMATCH");
      const call = { started: 0, sent: 0, finished: 0 };
      try {
        return await current.run(call, listener, event, command, ...args);
      } finally {
        // 合計だけでは、別の IPC の二重送信が直送を相殺してしまう。
        if (call.started === 1 && call.sent === 1 && call.finished === 1)
          verified++;
        else failed = true;
      }
    });
  };
  return () => verified;
}

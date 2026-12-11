import { invoke } from "./tauri";

/** 保持のときだけ、IPC キューの待機後も bridge に渡す直前に競合を照合する。 */
export function checkedWrite(beforeWrite?: () => void) {
  if (!beforeWrite) return invoke;
  return async <T>(
    command: string,
    args: Record<string, unknown>,
  ): Promise<T> => {
    beforeWrite();
    const skipped = Symbol();
    let reason: unknown;
    const result = await invoke<T | typeof skipped>(command, args, {
      allow: () => {
        try {
          beforeWrite();
          return true;
        } catch (error) {
          reason = error;
          return false;
        }
      },
      cancelledValue: skipped,
    });
    if (result === skipped) throw reason;
    return result;
  };
}

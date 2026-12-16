import { useEffect } from "react";
import { applyReceivedBeatRows } from "./beatRowApply";
import { registerBeatRowReceiver } from "./beatRowRefresh";

/**
 * 表示中のグリッドパネルだけが、見えているカードの行を受ける（W10r-2）。
 * 受け手は一つだけなので、隠れたパネルは登録せず、表示に戻った時に登録し直す。
 */
export function useBeatRowReceiver(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return undefined;
    return registerBeatRowReceiver(applyReceivedBeatRows);
  }, [enabled]);
}

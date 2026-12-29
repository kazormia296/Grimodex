import type { DocumentKey } from "@/features/editor/document/documentKey";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
import { externalEditConflictArrival } from "@/lib/externalEditConflictRegistry";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
} from "./externalWriteStore";

/** 保持の途中で 2 件目の外の書込みが分かり、書かずに取りやめた。知らせるのは帯。 */
export class KeepInterruptedError extends AlreadyNotifiedSaveError {}

type UnseenWriteDelivery = (document: DocumentKey) => Promise<void>;
/** 呼んだ時の feed の位置を控え、その後の行を届ける関数を返す。 */
type OpenUnseenWriteDelivery = () => UnseenWriteDelivery;
let openDelivery: OpenUnseenWriteDelivery | null = null;

export function setUnseenWriteDelivery(
  next: OpenUnseenWriteDelivery | null,
): void {
  openDelivery = next;
}

export function holdConflict(document: string | DocumentKey) {
  const key = externalDocumentStateKey(document);
  const held = externalEditConflictArrival(key);
  const opened = openDelivery;
  const deliver = opened?.();
  const isCurrent = () => {
    const now = externalEditConflictArrival(key);
    return now === undefined || now === held;
  };
  const assertCurrent = (onStale?: () => void) => {
    if (isCurrent()) return;
    onStale?.();
    throw new KeepInterruptedError("A newer external write arrived");
  };
  return {
    assertCurrent,
    async confirmRead() {
      if (openDelivery !== opened) {
        throw new AlreadyNotifiedSaveError("The external write feed changed");
      }
      if (deliver && typeof document !== "string") await deliver(document);
      assertCurrent();
    },
    /** 待つ間に 2 件目が届いていれば外さず false を返す。知らせるのは呼び手。 */
    release(): boolean {
      if (!isCurrent()) return false;
      useExternalWriteStore.getState().shiftConflict(document);
      return true;
    },
  };
}

import { useEffect, useState, useSyncExternalStore } from "react";
import type { AiDataConsentDialog } from "./AiDataConsentDialog";
import {
  acceptActiveAiDataConsent,
  declineActiveAiDataConsent,
  getActiveAiDataConsentRequest,
  subscribeAiDataConsent,
} from "./aiDataConsentBroker";

type DialogComponent = typeof AiDataConsentDialog;

// 同意の dialog は、同意の要求が出た時だけ読み込む（起動時の JS から外すため）。
// 読み込みが終わるまで dialog は出ない。同意の受け付けは dialog の操作だけなので、
// 読み込み中・失敗後に要求が承認されることはない（fail-closed）。
let loadedDialog: DialogComponent | null = null;
let loadingDialog: Promise<DialogComponent> | null = null;

function loadDialog(): Promise<DialogComponent> {
  loadingDialog ??= import("./AiDataConsentDialog").then(
    (module) => (loadedDialog = module.AiDataConsentDialog),
    (cause: unknown) => {
      // 失敗を覚えない。次の要求で読み込みをやり直せるようにする。
      loadingDialog = null;
      throw cause;
    },
  );
  return loadingDialog;
}

export function AiDataConsentGate() {
  const request = useSyncExternalStore(
    subscribeAiDataConsent,
    getActiveAiDataConsentRequest,
    () => null,
  );
  // 関数を直に渡すと React は初期値を作る関数として呼ぶので、関数で包む。
  const [Dialog, setDialog] = useState<DialogComponent | null>(
    () => loadedDialog,
  );

  useEffect(() => {
    if (!request || Dialog) return;
    let current = true;
    loadDialog().then(
      (component) => {
        if (current) setDialog(() => component);
      },
      () => {
        // dialog を出せない要求は「同意なし」として断る。送信は行われず、
        // 呼び手には既存の `ai-data-consent-required` が返る。
        // 待っている次の要求は、その要求として読み込みを試す。断るのは、この要求が
        // まだ active の時だけ（別の要求に替わっていたら、その要求を巻き込まない）。
        if (current && getActiveAiDataConsentRequest() === request) {
          declineActiveAiDataConsent();
        }
      },
    );
    return () => {
      current = false;
    };
  }, [request, Dialog]);

  if (!request || !Dialog) return null;
  return (
    <Dialog
      open
      disclosure={request.disclosure}
      onAccept={acceptActiveAiDataConsent}
      onDecline={declineActiveAiDataConsent}
    />
  );
}

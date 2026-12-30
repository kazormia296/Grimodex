import { useCallback, useEffect, useRef, useState } from "react";
import { subscribeExternalWrites } from "@/features/concurrency/externalWriteListReloads";
import {
  cancelAuthorOrder,
  createAuthorOrder,
  listAuthorOrders,
  type AuthorOrderEnd,
  type AuthorOrderRow,
} from "@/lib/chronicleAuthorOrders";
import { trackPendingEditorWrite } from "@/lib/editorQuiescence";
import { tryAcquireChronicleAction } from "./chronicleActionLock";
import {
  authorOrderSeen,
  sameAuthorOrderChronology,
} from "./chronicleAuthorOrderModel";
import { chronicleScopeKey, type ChronicleScope } from "./chronicleScope";
import type { ChronicleTemporalView } from "./useChronicleTemporalInputs";

export interface ChronicleAuthorOrdersState {
  /** 読み込み前と、読み込めない場所（Web 版など）では null。 */
  orders: AuthorOrderRow[] | null;
  loadFailed: boolean;
  busy: boolean;
  retry: () => void;
  add: (before: AuthorOrderEnd, after: AuthorOrderEnd) => Promise<boolean>;
  remove: (order: AuthorOrderRow) => Promise<boolean>;
}

export function useChronicleAuthorOrders(
  scope: ChronicleScope | null,
  enabled: boolean,
  temporal: ChronicleTemporalView,
  onWriteFailed: () => void,
): ChronicleAuthorOrdersState {
  const projectId = scope?.projectId;
  const scopeKey = scope ? chronicleScopeKey(scope) : null;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const [loaded, setLoaded] = useState<{
    scopeKey: string;
    orders: AuthorOrderRow[];
  } | null>(null);
  const [failedScopeKey, setFailedScopeKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const retry = useCallback(() => setRevision((value) => value + 1), []);
  const { inputs, readLatest, reload } = temporal;

  // 出来事や場面の値が読み直された時は、一覧の照合の値も読み直す。
  useEffect(() => {
    if (!enabled || !scopeKey || !projectId) return;
    let cancelled = false;
    void listAuthorOrders(projectId)
      .then((orders) => {
        if (cancelled) return;
        setLoaded({ scopeKey, orders: Array.isArray(orders) ? orders : [] });
        setFailedScopeKey(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        console.warn("chronicle: author order list failed", error);
        setFailedScopeKey(scopeKey);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, scopeKey, projectId, inputs, revision]);

  // 別の窓などの登録・取り消しを反映する。
  useEffect(() => {
    if (!enabled || !projectId) return;
    const unsubscribe = subscribeExternalWrites((events) => {
      if (
        events.some(
          (row) =>
            row.projectId === projectId && row.entityType === "author-order",
        )
      ) {
        retry();
      }
    });
    return () => {
      unsubscribe();
    };
  }, [enabled, projectId, retry]);

  const write = useCallback(
    async (run: (current: () => boolean) => Promise<void>) => {
      if (!projectId || !scopeKey) return false;
      const release = tryAcquireChronicleAction(projectId);
      if (!release) return false;
      const current = () => scopeKeyRef.current === scopeKey;
      setBusy(true);
      // 作品の切り替えは、送った書き込みの終わりを待つ。
      const result = run(current).then(
        () => true,
        (error: unknown) => {
          console.warn("chronicle: author order write failed", error);
          if (current()) {
            onWriteFailed();
            reload();
          }
          return false;
        },
      );
      void trackPendingEditorWrite(result);
      try {
        return await result;
      } finally {
        release();
        setBusy(false);
        retry();
      }
    },
    [projectId, scopeKey, onWriteFailed, reload, retry],
  );

  const add = useCallback(
    (before: AuthorOrderEnd, after: AuthorOrderEnd) =>
      write(async (current) => {
        const latest = await readLatest();
        if (!current()) return;
        if (
          !inputs ||
          !latest ||
          !sameAuthorOrderChronology(inputs, latest, before) ||
          !sameAuthorOrderChronology(inputs, latest, after)
        ) {
          throw new Error("AUTHOR_ORDER_STALE");
        }
        await createAuthorOrder(
          {
            projectId: projectId!,
            before,
            after,
            seen: {
              before: authorOrderSeen(latest, before)!,
              after: authorOrderSeen(latest, after)!,
            },
          },
          { allow: current },
        );
      }),
    [write, readLatest, inputs, projectId],
  );

  const remove = useCallback(
    (order: AuthorOrderRow) =>
      write(async (current) => {
        // 照合の値は、書き込み側が読んだ今の値を使う。
        const orders = await listAuthorOrders(projectId!);
        if (!current()) return;
        const latest = orders.find(
          (row) =>
            row.orderId === order.orderId &&
            row.rowVersion === order.rowVersion,
        );
        // 既に無い組は、読み直しで一覧から消える。
        if (!latest) return;
        await cancelAuthorOrder(
          {
            projectId: projectId!,
            orderId: latest.orderId,
            rowVersion: latest.rowVersion,
            seen: latest.seen,
          },
          { allow: current },
        );
      }),
    [write, projectId],
  );

  return {
    orders: enabled && loaded?.scopeKey === scopeKey ? loaded.orders : null,
    loadFailed: enabled && failedScopeKey === scopeKey && scopeKey !== null,
    busy,
    retry,
    add,
    remove,
  };
}

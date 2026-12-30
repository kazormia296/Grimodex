import { createCanonicalWriteContext } from "@/features/native-writes/writeContext";
import { invoke } from "@/lib/tauri";

/** 作者が登録した前後の端。場面か出来事のどちらか。 */
export type AuthorOrderEnd =
  | { kind: "scene"; sceneId: string }
  | { kind: "event"; eventId: string };

/** 書き込みの時に照合する値。場面は日付などの欄、出来事は版、消えた端は null。 */
export type AuthorOrderSeen = number | Record<string, unknown>;

export interface AuthorOrderRow {
  orderId: string;
  before: AuthorOrderEnd;
  after: AuthorOrderEnd;
  rowVersion: number;
  seen: {
    before: AuthorOrderSeen | null;
    after: AuthorOrderSeen | null;
  };
}

interface DispatchGuard {
  /** 送る直前に呼ぶ。開いている作品が変わっていたら送らない。 */
  allow: () => boolean;
}

export function listAuthorOrders(projectId: string): Promise<AuthorOrderRow[]> {
  return invoke<AuthorOrderRow[]>("narrative_author_order_list", { projectId });
}

export async function createAuthorOrder(
  input: {
    projectId: string;
    before: AuthorOrderEnd;
    after: AuthorOrderEnd;
    seen: { before: AuthorOrderSeen; after: AuthorOrderSeen };
  },
  guard: DispatchGuard,
): Promise<void> {
  await invoke<unknown>(
    "narrative_author_order_create",
    { payload: { ...createCanonicalWriteContext("human"), ...input } },
    { allow: guard.allow, cancelledValue: null },
  );
}

export async function cancelAuthorOrder(
  input: {
    projectId: string;
    orderId: string;
    rowVersion: number;
    seen: AuthorOrderRow["seen"];
  },
  guard: DispatchGuard,
): Promise<void> {
  await invoke<unknown>(
    "narrative_author_order_cancel",
    { payload: { ...createCanonicalWriteContext("human"), ...input } },
    { allow: guard.allow, cancelledValue: null },
  );
}

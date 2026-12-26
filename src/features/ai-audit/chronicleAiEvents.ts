// 年表の AI 抽出を通って取り込まれた出来事の一覧（監査 ZIP 用）。
// どの出来事を含めるかは Native の読み取り（chronicle_ai_event_list）が決める。
// ここでは ZIP へ出す 4 項目だけを取り出し、番号の形式をもう一度確かめる。
import { invoke } from "@/lib/tauri";

export interface ChronicleAiEventRow {
  /** 出来事の id。Grimodex が作る形式でない値は空にする。 */
  readonly eventId: string;
  readonly kind: "event";
  /** 取り込んだ日時。 */
  readonly appliedAt: string;
  /** 取り込みが取り消し済みか。 */
  readonly undone: boolean;
}

const NATIVE_EVENT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function unexpectedShape(): Error {
  return new Error("chronicle_ai_event_list: unexpected shape");
}

export function toChronicleAiEventRows(value: unknown): ChronicleAiEventRow[] {
  if (!Array.isArray(value)) throw unexpectedShape();
  return value.map((entry: unknown) => {
    const { eventId, kind, appliedAt, undone } = (entry ?? {}) as Record<
      string,
      unknown
    >;
    if (
      typeof eventId !== "string" ||
      kind !== "event" ||
      typeof appliedAt !== "string" ||
      typeof undone !== "boolean"
    ) {
      throw unexpectedShape();
    }
    return {
      eventId: NATIVE_EVENT_ID.test(eventId) ? eventId : "",
      kind,
      appliedAt,
      undone,
    };
  });
}

export function readChronicleAiEvents(projectId: string): Promise<unknown> {
  return invoke<unknown>("chronicle_ai_event_list", { projectId });
}

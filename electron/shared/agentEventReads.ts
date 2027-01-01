/**
 * 1 つの回で AI に渡した出来事の版の記録と、それを書き込みの根拠にする規則。
 * renderer の agent loop と Main の回が同じ物を使う。DB も store も読まない。
 */

/**
 * 共有キャッシュとは別に、1 回のループでモデルに渡した出来事の版を持つ。一覧が返す欄の版と、
 * 全部の欄を渡した版は分けて持つ。
 */
export interface AgentToolLoop {
  beginBatch(): void;
  /**
   * `listPrefix` は一覧の行の終わりまで、`fullPrefix` は詳細の全部の欄の終わりまで。
   */
  observe(
    id: string,
    version: number,
    prefix: string,
    ends?: { listPrefix?: string; fullPrefix?: string },
  ): void;
  deliver(content: string): void;
  commit(): void;
  /** `base` は更新の照合に使った版。省くと自分で作った出来事。 */
  noteWritten(id: string, version: number, base?: number): void;
  forget(id: string): void;
  versionFor(id: string): number | undefined;
  /** 前の応答までに全部の欄を渡した版。 */
  fullVersionFor(id: string): number | undefined;
  /** 直近の詳細が、全部の欄までは渡らなかったか。 */
  wasDetailCut(id: string): boolean;
}

interface SeenEvent {
  version: number;
  fullVersion?: number;
  /** この応答の一覧の行で渡す版。 */
  listedVersion?: number;
}

export function createAgentToolLoop(): AgentToolLoop {
  const seen = new Map<string, SeenEvent>();
  const pending = new Map<string, SeenEvent>();
  const cutDetails = new Set<string>();
  const observed: {
    id: string;
    version: number;
    prefix: string;
    listPrefix?: string;
    fullPrefix?: string;
  }[] = [];
  const smaller = (a: number | undefined, b: number) => Math.min(a ?? b, b);
  return {
    beginBatch() {
      observed.length = 0;
      pending.clear();
    },
    observe(id, version, prefix, ends) {
      observed.push({ id, version, prefix, ...ends });
    },
    deliver(content) {
      for (const { id, version, prefix, ...ends } of observed) {
        const full =
          ends.fullPrefix !== undefined && content.startsWith(ends.fullPrefix);
        if (ends.fullPrefix !== undefined) {
          if (full) cutDetails.delete(id);
          else cutDetails.add(id);
        }
        if (!content.startsWith(prefix)) continue;
        // 同じ応答で版が違う時は、小さい方を使う。
        const event = pending.get(id) ?? { version };
        event.version = smaller(event.version, version);
        if (full) event.fullVersion = smaller(event.fullVersion, version);
        if (
          ends.listPrefix !== undefined &&
          content.startsWith(ends.listPrefix)
        ) {
          event.listedVersion = smaller(event.listedVersion, version);
        }
        pending.set(id, event);
      }
      observed.length = 0;
    },
    commit() {
      for (const [id, { version, fullVersion, listedVersion }] of pending) {
        const row = seen.get(id);
        if (!row || fullVersion !== undefined) {
          seen.set(id, { version, fullVersion });
        } else if (listedVersion !== undefined) {
          // 一覧の読み直しは版だけを進め、全部の欄を渡した版は変えない。
          row.version = listedVersion;
        }
      }
      pending.clear();
    },
    noteWritten(id, version, base) {
      if (base === undefined) {
        seen.set(id, { version, fullVersion: version });
        return;
      }
      const delivered = seen.get(id);
      const waiting = pending.get(id);
      const advance = version === base + 1;
      // 読みのない出来事は、一覧の欄の版だけを持つ。次の版でなければ基準版を記録する。
      if (!delivered && !waiting) {
        seen.set(id, { version: advance ? version : base });
        return;
      }
      if (!advance) return;
      // 前の応答までの版と、この応答で渡す版を分けたまま、基準版と同じ欄だけを進める。
      // この応答の読みは、commit まで書込みの根拠にしない。
      for (const held of [delivered, waiting]) {
        if (!held) continue;
        if (held.version === base) held.version = version;
        if (held.fullVersion === base) held.fullVersion = version;
        if (held.listedVersion === base) held.listedVersion = version;
      }
    },
    forget(id) {
      seen.delete(id);
      pending.delete(id);
      cutDetails.delete(id);
    },
    versionFor(id) {
      // 同じ応答で読みと書込みが並ぶときは、既に渡した版を優先する。
      return (seen.get(id) ?? pending.get(id))?.version;
    },
    fullVersionFor(id) {
      return seen.get(id)?.fullVersion;
    },
    wasDetailCut(id) {
      return cutDetails.has(id);
    },
  };
}

export interface EventVersionRow {
  readonly id: string;
  readonly version: number;
}

/** 年表の読みが返した出来事の版を、結果の文の位置と合わせて記録する。 */
export function observeEventReads(
  loop: Pick<AgentToolLoop, "observe">,
  name: string,
  events: readonly EventVersionRow[],
  content: unknown,
) {
  if (!content) return;
  type Item = { id?: string; eventId?: string };
  const data = content as Item & {
    events?: Item[];
    recentEvents?: Item[];
    offpage?: Item[];
  };
  const items =
    name === "get_event_detail"
      ? [data]
      : name === "get_chronicle_state"
        ? [...(data.recentEvents ?? []), ...(data.offpage ?? [])]
        : (data.events ?? []);
  const key = name === "get_chronicle_state" ? "eventId" : "id";
  const versions = new Map(events.map((e) => [e.id, e.version]));
  const json = JSON.stringify(content);
  // 詳細は参加者の欄の終わりまで渡った時に、全部の欄を渡した扱いにする。
  let fullPrefix: string | undefined;
  if (name === "get_event_detail") {
    const participants = (content as { participants?: unknown }).participants;
    const field = `"participants":${JSON.stringify(participants)}`;
    const at = json.indexOf(field);
    if (at >= 0) fullPrefix = json.slice(0, at + field.length);
  }
  let offset = 0;
  for (const item of items) {
    const id = item[key];
    if (id === undefined) continue;
    const version = versions.get(id);
    if (version === undefined) continue;
    // 場面にも同じ id があり得るので、結果の順に出来事の行ごと位置を特定する。
    const row = JSON.stringify(item);
    const start = json.indexOf(row, offset);
    if (start < 0) continue;
    offset = start + row.length;
    const field = `"${key}":${JSON.stringify(id)}`;
    const end = start + row.indexOf(field) + field.length;
    // 一覧が返す欄をすべて持つ行だけを、一覧の読み直しとして数える。
    const listPrefix =
      name === "list_events" ? json.slice(0, offset) : undefined;
    loop.observe(id, version, json.slice(0, end), { listPrefix, fullPrefix });
  }
}

/** 一覧だけを渡した出来事でも更新できる引数。ほかは詳細の読みが要る。 */
const LIST_UPDATE_FIELDS = new Set([
  "eventId",
  "baseVersion",
  "title",
  "kind",
  "primaryCodexId",
  "startTime",
  "startMinute",
  "startGranularity",
  "precision",
]);

/** 版が合わない失敗の文か。 */
export function isVersionConflictMessage(message: string): boolean {
  const text = message.toLowerCase();
  return (
    text.includes("version conflict") ||
    /version \d+ conflict/.test(text) ||
    /version \d+ not found/.test(text)
  );
}

/** 渡した値のある引数に、詳細の読みが要る欄があるか。 */
function eventUpdateNeedsDetail(
  input: Readonly<Record<string, unknown>>,
): boolean {
  return Object.entries(input).some(
    ([field, value]) => value !== undefined && !LIST_UPDATE_FIELDS.has(field),
  );
}

/**
 * 更新の照合に使う版。一覧の欄だけの更新は AI に渡した版で、読みが無ければ今の版。
 * ほかの欄は全部の欄を渡した版が要り、無ければ undefined を返す（書かずに詳細の読みを案内する）。
 */
export function eventUpdateVersion(
  eventId: string,
  input: Readonly<Record<string, unknown>>,
  loop: Pick<AgentToolLoop, "versionFor" | "fullVersionFor">,
  current: number,
): number | undefined {
  return eventUpdateNeedsDetail(input)
    ? loop.fullVersionFor(eventId)
    : (loop.versionFor(eventId) ?? current);
}

/**
 * 出来事の詳細の読みを AI に案内する文。全部の欄が渡らなかった詳細は、同じ読みを勧めない。
 * id は AI が渡した値から、前後の空白を除いた物。
 */
export function readEventDetailFirstText(
  eventId: string,
  loop: Pick<AgentToolLoop, "wasDetailCut">,
): string {
  return loop.wasDetailCut(eventId)
    ? `Event '${eventId}' is too long to read in full in this turn: its note and participants cannot be changed and it cannot be deleted here. The author can change participants or delete it in the app; a model with a larger context window can read it in full. Its title, kind and start date can still be changed (if that fails, read list_events again, filtered by this event's kind).`
    : `Read event '${eventId}' with get_event_detail before changing its note or participants, or deleting it.`;
}

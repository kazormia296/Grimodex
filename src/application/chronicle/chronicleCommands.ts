import type { EventRow } from "@/features/chronicle/api";
import type { ChronicleDatePatch } from "@/features/tree/treeStore";

export interface ChronicleCreateInput {
  title: string;
  primaryCodexId?: string;
  laneGroup?: string;
  startTime?: number;
  startMinute?: number;
  startGranularity?: EventRow["startGranularity"];
  precision?: EventRow["precision"];
}

export interface ChronicleCreatedEvent {
  id: string;
  title: string;
}

export interface ChronicleVersionedWriteResult {
  version: number;
}

/** Context carried only by a draft that was queued before lifecycle quiescence. */
export interface ChronicleWriteOptions {
  preexistingDraft?: boolean;
  beforeWrite?: () => void;
  /** 出来事の更新だけ。順番待ちの中で版を決め、その版の完全一致で書く（reject は書かない）。 */
  resolveBaseVersion?: () => Promise<number>;
  /** 出来事の更新が実際に使う版。保存失敗の照合に使う。 */
  onBaseVersion?: (version: number) => void;
}

export interface ChroniclePatchOptions extends ChronicleWriteOptions {
  baseVersion?: number;
}

/**
 * 参加者の 1 回の操作。画面の一覧は保存の応答と再読み込みの後でしか新しくならないので、
 * 全件ではなく操作を運び、書く直前の参加者に当てはめる。
 */
export type ParticipantChange = { add: string } | { remove: string };

/** 操作を今の参加者に当てはめる。変化が無ければ null（書かない）。 */
export function applyParticipantChange(
  current: readonly string[],
  change: ParticipantChange,
): string[] | null {
  if ("add" in change) {
    return current.includes(change.add) ? null : [...current, change.add];
  }
  return current.includes(change.remove)
    ? current.filter((id) => id !== change.remove)
    : null;
}

export interface ChronicleCommandPorts {
  event: {
    create(input: ChronicleCreateInput): Promise<ChronicleCreatedEvent>;
    update(
      input: { eventId: string; baseVersion?: number } & Partial<EventRow>,
      options?: ChronicleWriteOptions,
    ): Promise<ChronicleVersionedWriteResult>;
    delete(
      eventId: string,
      options?: { baseVersion?: number },
    ): Promise<ChronicleVersionedWriteResult>;
    addRelation(causeId: string, effectId: string): Promise<void>;
    removeRelation(causeId: string, effectId: string): Promise<void>;
    changeParticipants(
      eventId: string,
      change: ParticipantChange,
      options?: { baseVersion?: number },
    ): Promise<ChronicleVersionedWriteResult>;
    linkScene(sceneId: string, eventId: string): Promise<void>;
    unlinkScene(sceneId: string, eventId: string): Promise<void>;
  };
  scene: {
    updateTitle(
      sceneId: string,
      title: string,
      options?: ChronicleWriteOptions,
    ): Promise<void>;
    updateSynopsis(
      sceneId: string,
      synopsis: string,
      options?: ChronicleWriteOptions,
    ): Promise<void>;
    updatePov(
      sceneId: string,
      codexId: string | null,
      options?: ChronicleWriteOptions,
    ): Promise<void>;
    updateLocation(
      sceneId: string,
      codexId: string | null,
      options?: ChronicleWriteOptions,
    ): Promise<void>;
    updateDate(
      sceneId: string,
      patch: ChronicleDatePatch,
      options?: ChronicleWriteOptions,
    ): Promise<void>;
  };
}

const EMPTY_SCENE_DATE: ChronicleDatePatch = {
  chronicleStartTime: null,
  chronicleStartMinute: null,
  chronicleStartGranularity: "none",
  chronicleEndTime: null,
  chronicleEndMinute: null,
  chronicleEndGranularity: "none",
};

function sceneDatePatch(patch: Partial<EventRow>): ChronicleDatePatch {
  const result: ChronicleDatePatch = {};
  if ("startTime" in patch) result.chronicleStartTime = patch.startTime;
  if ("endTime" in patch) result.chronicleEndTime = patch.endTime;
  if ("startMinute" in patch) result.chronicleStartMinute = patch.startMinute;
  if ("endMinute" in patch) result.chronicleEndMinute = patch.endMinute;
  if ("startGranularity" in patch)
    result.chronicleStartGranularity = patch.startGranularity;
  if ("endGranularity" in patch)
    result.chronicleEndGranularity = patch.endGranularity;
  if ("precision" in patch) result.chroniclePrecision = patch.precision;
  return result;
}

/** Applies the shared Chronicle edit contract to either a real event or a scene-event projection. */
export async function patchChronicleItem(
  target: { kind: "event" | "scene"; id: string },
  patch: Partial<EventRow>,
  ports: ChronicleCommandPorts,
  options?: ChroniclePatchOptions,
): Promise<ChronicleVersionedWriteResult | void> {
  if (target.kind === "event") {
    const input = {
      eventId: target.id,
      ...patch,
      ...(options?.baseVersion === undefined
        ? {}
        : { baseVersion: options.baseVersion }),
    };
    const writeOptions: ChronicleWriteOptions = {
      ...(options?.preexistingDraft === true ? { preexistingDraft: true } : {}),
      ...(options?.resolveBaseVersion
        ? { resolveBaseVersion: options.resolveBaseVersion }
        : {}),
      ...(options?.beforeWrite && { beforeWrite: options.beforeWrite }),
      ...(options?.onBaseVersion && { onBaseVersion: options.onBaseVersion }),
    };
    return Object.keys(writeOptions).length > 0
      ? ports.event.update(input, writeOptions)
      : ports.event.update(input);
  }

  if (patch.title != null) {
    if (options?.preexistingDraft === true)
      await ports.scene.updateTitle(target.id, patch.title, {
        preexistingDraft: true,
      });
    else await ports.scene.updateTitle(target.id, patch.title);
  }
  if ("note" in patch) {
    if (options?.preexistingDraft === true)
      await ports.scene.updateSynopsis(target.id, patch.note ?? "", {
        preexistingDraft: true,
      });
    else await ports.scene.updateSynopsis(target.id, patch.note ?? "");
  }
  // 画面の「なし」「未割当」は空文字で届く。出来事の更新では空文字が消去
  // だが、場面の列は空文字を受け付けないので null にそろえる。
  if ("primaryCodexId" in patch) {
    const povId = patch.primaryCodexId || null;
    if (options?.preexistingDraft === true)
      await ports.scene.updatePov(target.id, povId, { preexistingDraft: true });
    else await ports.scene.updatePov(target.id, povId);
  }
  if ("locationCodexId" in patch) {
    const locationId = patch.locationCodexId || null;
    if (options?.preexistingDraft === true)
      await ports.scene.updateLocation(target.id, locationId, {
        preexistingDraft: true,
      });
    else await ports.scene.updateLocation(target.id, locationId);
  }
  const datePatch = sceneDatePatch(patch);
  if (Object.keys(datePatch).length > 0) {
    if (options?.preexistingDraft === true)
      await ports.scene.updateDate(target.id, datePatch, {
        preexistingDraft: true,
      });
    else await ports.scene.updateDate(target.id, datePatch);
  }
}

export async function clearChronicleDate(
  sceneId: string,
  ports: ChronicleCommandPorts,
): Promise<void> {
  await ports.scene.updateDate(sceneId, EMPTY_SCENE_DATE);
}

export async function deleteChronicleItem(
  target: { kind: "event" | "scene"; id: string },
  ports: ChronicleCommandPorts,
  options?: { baseVersion?: number },
): Promise<ChronicleVersionedWriteResult | void> {
  if (target.kind === "scene") {
    await clearChronicleDate(target.id, ports);
    return;
  }
  return options?.baseVersion === undefined
    ? ports.event.delete(target.id)
    : ports.event.delete(target.id, options);
}

export async function createChronicleEvent(
  input: ChronicleCreateInput,
  ports: ChronicleCommandPorts,
): Promise<ChronicleCreatedEvent> {
  return ports.event.create(input);
}

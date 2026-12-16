import { isSceneDisplayedInGroup } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { useTabStore } from "@/features/editor/tabStore";
import {
  isGridBeatMutationRunning,
  isGridBeatPending,
} from "@/features/editor/beat/gridBeatMutationQueue";
import {
  gridBeatScope,
  isUnplacedBeatEditingLocked,
} from "@/features/editor/inlineAi/inlineAiPeerGuard";
import {
  beatDocOf,
  getUnplacedBeatBasis,
  recordUnplacedBeatBasis,
} from "@/features/editor/beat/unplacedBeatBasis";
import { buildUnplacedBeatPreview } from "@/features/editor/beat/unplacedBeatPreview";
import {
  isUnplacedBeatLoading,
  setLoadedBeats,
} from "@/features/editor/beat/unplacedBeatLoad";
import {
  type UnplacedBeat,
  useUnplacedBeatsStore,
} from "@/features/editor/beat/unplacedBeatsStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useGridVirtualEditingStore } from "./gridVirtualEditingStore";
import type { BeatRow } from "./readBeatRows";

/**
 * 受けた行を、この窓でどう扱うか（W10r-2）。
 * none：何も書かない（保留・古い版・同じ版・対象外）。
 * record-version：列は同じで版だけ進む（基点の版だけ書く。置き場と一覧は触らない）。
 * apply：置き場・基点・一覧を同じ行から更新する（通知は出さない）。
 * preview-only：読込み前の場面は一覧だけ更新する（置き場と基点は作らない）。
 */
export type BeatRowAction =
  | "none"
  | "record-version"
  | "apply"
  | "preview-only";

export interface BeatRowFacts {
  nodeType: string;
  archived: boolean;
  version: number;
  /** 行の列の正規化した形。判定できない（beats が null）時は null。 */
  rowDoc: string | null;
  /** この窓がこの場面に仕事を持つ（編集・表示・読込み・書込み・途中入力・変換のいずれか）。 */
  busy: boolean;
  /** この窓の置き場に、この場面の列が入っている。 */
  hydrated: boolean;
  basis: { version: number; doc: string } | undefined;
  /** 置き場の今の列の正規化した形（読込み済みの時）。 */
  storeDoc: string | null;
  /** 読込み前の場面で、一覧に反映した最後の版。無ければ -1。 */
  seenVersion: number;
}

export function decideBeatRowAction(facts: BeatRowFacts): BeatRowAction {
  if (facts.nodeType !== "scene" || facts.archived) return "none";
  if (facts.rowDoc === null || facts.busy) return "none";
  if (!facts.hydrated) {
    return facts.version > facts.seenVersion ? "preview-only" : "none";
  }
  // 基点が無い、または置き場が基点と違う（この窓の未保存の差）時は保留する。
  if (!facts.basis || facts.storeDoc !== facts.basis.doc) return "none";
  // 基点と同じ版か古い版の行は採らない。同じ版で内容が違う行も、何も書かずに保留する。
  if (facts.version <= facts.basis.version) return "none";
  return facts.rowDoc === facts.basis.doc ? "record-version" : "apply";
}

// 読込み前の場面で、一覧に反映した最後の版（古い応答で一覧を戻さないため）。プロジェクトごとに分ける。
const previewSeenVersions = new Map<string, number>();

function seenKey(projectId: string, sceneId: string): string {
  // 作業場を開き直すと版が戻りうるので、作業場の印も含める。
  return `${gridBeatScope()}|${projectId}|${sceneId}`;
}

/** 試験のための初期化（読込み前の場面の一覧の版の覚えを空にする）。 */
export function resetBeatRowPreviewSeenForTests(): void {
  previewSeenVersions.clear();
}

function isHydrated(sceneId: string): boolean {
  return Object.prototype.hasOwnProperty.call(
    useUnplacedBeatsStore.getState().sceneBeats,
    sceneId,
  );
}

/**
 * この窓がこの場面に仕事を持つか。木のアクティブな場面（未配置ビートの欄に出ている場面。
 * リニア表示は詳細の場面をこれに合わせる）、編集面（両方のグループのタブ）、カードの編集や
 * 追加欄・準備中、別の読込み、書込みの実行、途中入力、変換、AI の停止のいずれかなら true。
 */
function isWindowBusy(sceneId: string): boolean {
  if (useTreeStore.getState().activeSceneId === sceneId) {
    return true;
  }
  if (useGridVirtualEditingStore.getState().editingRowIds.has(sceneId)) {
    return true;
  }
  const tabs = useTabStore.getState();
  if (
    isSceneDisplayedInGroup(sceneId, 0, tabs) ||
    isSceneDisplayedInGroup(sceneId, 1, tabs)
  ) {
    return true;
  }
  return (
    isUnplacedBeatLoading(sceneId) ||
    isGridBeatMutationRunning(sceneId) ||
    isGridBeatPending(sceneId) ||
    isUnplacedBeatEditingLocked(sceneId)
  );
}

function writePreviewFromStore(sceneId: string): void {
  const beats = useUnplacedBeatsStore.getState().getBeats(sceneId);
  const { unplacedBeatPreview: unplaced, unplacedBeatIds } =
    buildUnplacedBeatPreview(beats);
  useTreeStore
    .getState()
    .setNodePreview(sceneId, { unplaced, unplacedBeatIds });
}

function writePreviewIfChanged(sceneId: string, rowBeats: unknown[]): void {
  const { unplacedBeatPreview: unplaced, unplacedBeatIds } =
    buildUnplacedBeatPreview(
      rowBeats as Parameters<typeof buildUnplacedBeatPreview>[0],
    );
  const prev = useTreeStore.getState().nodePreviews[sceneId];
  if (
    prev?.unplaced === unplaced &&
    JSON.stringify(prev.unplacedBeatIds ?? []) ===
      JSON.stringify(unplacedBeatIds)
  ) {
    return;
  }
  useTreeStore
    .getState()
    .setNodePreview(sceneId, { unplaced, unplacedBeatIds });
}

/**
 * 見えているカードへ届いた行を反映する（W10r-2）。判定は場面ごとに、同じ行から行う。
 * 置き場へは通知なしで入れる（通知を出すと、開いていない編集が未保存の変更と誤認されるため）。
 */
export function applyReceivedBeatRows(
  rows: ReadonlyMap<string, BeatRow>,
): void {
  for (const [sceneId, row] of rows) {
    const rowBeats: unknown[] | null = Array.isArray(row.beats)
      ? row.beats
      : null;
    // 列を判定できない行（beats が null）は、一覧も置き場も触らず保留する。
    if (rowBeats === null) continue;
    const rowDoc = beatDocOf(rowBeats);
    const hydrated = isHydrated(sceneId);
    const basis = getUnplacedBeatBasis(sceneId);
    const action = decideBeatRowAction({
      nodeType: row.nodeType,
      archived: row.archivedAt !== null,
      version: row.version,
      rowDoc,
      busy: isWindowBusy(sceneId),
      hydrated,
      basis,
      storeDoc: hydrated
        ? beatDocOf(useUnplacedBeatsStore.getState().getBeats(sceneId))
        : null,
      seenVersion:
        previewSeenVersions.get(seenKey(row.projectId, sceneId)) ?? -1,
    });
    switch (action) {
      case "apply":
        // DB の行の列（読込みで配列と確かめてある）。欄の形は直さない。
        setLoadedBeats(sceneId, rowBeats as unknown as UnplacedBeat[]);
        recordUnplacedBeatBasis(sceneId, row.version, rowDoc);
        writePreviewFromStore(sceneId);
        break;
      case "record-version":
        recordUnplacedBeatBasis(sceneId, row.version, rowDoc);
        break;
      case "preview-only":
        previewSeenVersions.set(seenKey(row.projectId, sceneId), row.version);
        writePreviewIfChanged(sceneId, rowBeats);
        break;
      case "none":
        break;
    }
  }
}

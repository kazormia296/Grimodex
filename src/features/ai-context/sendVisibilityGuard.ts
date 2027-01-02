import { AiVisibilityUnconfirmedError } from "@/features/codex/context/codexExclusionCheck";
import { useCodexStore } from "@/features/codex/codexStore";
import { detailVisibilityChanges } from "@/features/codex/detailVisibility";
import { isAutoStoryReady } from "@/features/codex/context/sceneTimeIndex";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { aiVisibilityVersion } from "./aiVisibilityVersion";

/** 値をキーの順に依らない文字列にする（Map と Set も、中身の並びで比べる）。 */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item instanceof Set) return [...item];
    if (item instanceof Map) {
      return [...item.entries()]
        .map(([key, entry]) => [String(key), entry])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    }
    return item;
  });
}

/**
 * 作品の見せ方の控え（1 回目の送信の時点）。項目ごとの値と、場面の読む順。
 * 場面の読む順は、並べ直しで番号が動いても、控えた場面どうしの前後が変わらなければ同じ。
 */
interface AiVisibilitySnapshot {
  values: Map<string, string>;
  /** 控えた時点の場面の id を読む順に並べたもの。 */
  scenes: string[];
  readingOrder: Map<string, number>;
}

/**
 * 作品の見せ方の現在の控え。Codex の項目の除外・Phase の指定・ノートの除外・場面の種類と
 * 時間順（前後関係）・保留などを見る。項目ごとの値のほか、版・Phase の指定・自動の時間軸は作品全体の値。
 * 送信の途中で新しく作られた項目・場面は、控えには入らないので、比べない。
 */
function aiVisibilitySnapshot(): AiVisibilitySnapshot {
  // 絞り込み・検索の一覧（entries）と、作品全体の行（completionTargets）は、別々に控える。
  // どちらかが変われば止まる（古い方の値で隠れないように）。全体の行は読み込みの途中でも残る。
  const codexState = useCodexStore.getState();
  const phase = usePhaseStore.getState();
  const tree = useTreeStore.getState();
  const values = new Map<string, string>();
  values.set("version", stableJson(aiVisibilityVersion()));
  values.set("detailInclusion", stableJson(detailVisibilityChanges()));
  for (const row of codexState.entries) {
    values.set(`codex:${row.id}`, stableJson(row.contextMode ?? null));
  }
  for (const row of codexState.completionTargets) {
    values.set(`codexAll:${row.id}`, stableJson(row.contextMode ?? null));
  }
  // 自動の解決は、作品全体の作中時刻がそろっているかで決まる。そろう・そろわないの切り替えを見る。
  values.set(
    "auto",
    stableJson(
      phase.resolutionMode === "auto"
        ? isAutoStoryReady(phase.sceneTimeIndex)
        : null,
    ),
  );
  for (const node of tree.nodes) {
    values.set(
      `node:${node.id}`,
      stableJson([node.nodeType, node.contextMode ?? null]),
    );
  }
  values.set("active", stableJson(tree.activeSceneId));
  values.set("phase", stableJson([phase.resolutionMode, phase.projectEpoch]));
  // Phase の除外の指定（contextModeOverride）を持つものだけを項目ごとに控える。
  // 指定の無い Phase は控えに入れず、読み込みで増えただけでは止めない（無いものとして比べる）。
  for (const [entryId, phases] of Object.entries(phase.phasesByEntry)) {
    const overridden = phases
      .filter((row) => row.contextModeOverride != null)
      .map((row) => [row.id, row.contextModeOverride, row.anchorNodeId ?? null])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    if (overridden.length > 0) {
      values.set(`phase:${entryId}`, stableJson(overridden));
    }
  }
  const { readingOrder, explicitStoryOrder, inheritedStoryOrder } =
    phase.sceneTimeIndex;
  for (const id of readingOrder.keys()) {
    values.set(
      `scene:${id}`,
      stableJson([
        explicitStoryOrder.get(id) ?? null,
        inheritedStoryOrder.get(id) ?? null,
      ]),
    );
  }
  const scenes = [...readingOrder.keys()].sort(
    (a, b) => (readingOrder.get(a) ?? 0) - (readingOrder.get(b) ?? 0),
  );
  return { values, scenes, readingOrder: new Map(readingOrder) };
}

export interface SendVisibilityGuard {
  /**
   * 送信の直前に呼び、見せ方を控える。最初の送信が出る（freeze）までは呼ぶたびに控え直す。
   * 送信の前に組み直された時は、組み直した後の見せ方で続ける（master の組み直し）。
   */
  begin(): void;
  /** 最初の送信が IPC に出た時に呼ぶ。以後の begin は控えを変えず、先の送信と比べる。 */
  freeze(): void;
  /** IPC の直前に呼ぶ。控えた項目が変わっていなければ true。読めなければ false（閉じる側）。 */
  unchanged(): boolean;
}

export function createSendVisibilityGuard(): SendVisibilityGuard {
  let first: AiVisibilitySnapshot | undefined;
  let frozen = false;
  return {
    begin() {
      if (frozen) return;
      try {
        first = aiVisibilitySnapshot();
      } catch {
        // 控えが取れない時は送らない（閉じる側）。
        throw new AiVisibilityUnconfirmedError();
      }
    },
    freeze() {
      frozen = true;
    },
    unchanged() {
      if (first === undefined) return false;
      try {
        const now = aiVisibilitySnapshot();
        const keys = new Set(first.values.keys());
        for (const key of now.values.keys()) {
          if (key.startsWith("phase:")) keys.add(key);
        }
        for (const key of keys) {
          const value = first.values.get(key);
          const current = now.values.get(key);
          if (current === value) continue;
          // 一覧（検索・絞り込み）から外れただけの項目は、作品全体の行で比べる（控えた値と同じ時だけ）。
          if (key.startsWith("codex:") && current === undefined) {
            const id = key.slice("codex:".length);
            if (now.values.get(`codexAll:${id}`) === value) continue;
          }
          return false;
        }
        // 控えた場面どうしの読む順。並べ直しで番号が変わっても、前後が同じなら通す。
        const order = first.scenes
          .filter((id) => now.readingOrder.has(id))
          .sort(
            (a, b) =>
              (now.readingOrder.get(a) ?? 0) - (now.readingOrder.get(b) ?? 0),
          );
        return (
          order.length === first.scenes.length &&
          order.every((id, index) => id === first?.scenes[index])
        );
      } catch {
        return false;
      }
    },
  };
}

/**
 * 1 回の送信の確かめ。IPC の直前の allow（版が変わったら止める）と、止めた時だけ
 * AiVisibilityUnconfirmedError に付け替える mapError を返す。
 */
export function beginVisibilityGate(
  guard: SendVisibilityGuard | undefined,
  allowDispatch?: () => boolean,
) {
  const visibility = guard ?? createSendVisibilityGuard();
  visibility.begin();
  let stopped = false;
  return {
    allow(): boolean {
      if (!visibility.unchanged()) {
        stopped = true;
        return false;
      }
      const ok = allowDispatch?.() ?? true;
      // 出ていく送信が決まったら、以後の比べは、この送信の見せ方からにする。
      if (ok) visibility.freeze();
      return ok;
    },
    mapError(error: unknown): never {
      if (stopped) throw new AiVisibilityUnconfirmedError();
      throw error;
    },
  };
}

/**
 * エージェントループ「1ターン」（LLM 応答 1 回分のツールバッチ）内で共有する
 * lazy キャッシュの基盤。ツール毎に同じ全件クエリ（listEvents 等）をフルロード
 * し直すのを避けるため、ロード結果を in-flight promise ごと共有する。
 *
 * 生存期間の契約:
 *  - runAgentLoop がツールバッチ実行前に beginAgentToolTurn() を呼び、毎ターン破棄。
 *  - write 系ツールがデータを変更したら明示 invalidate で即破棄。
 *  - key に projectId を含めるため、プロジェクト切替でも必ず無効化される。
 * リセット/invalidate は「余分な再ロード」を招くだけで stale を生まない（安全側）。
 *
 * agentLoop（汎用層）が chronicle 等のデータ層へ依存しないよう、リセットは
 * レジストリ経由にする（具体的な loader は chronicleToolCache.ts 側で登録）。
 */

// SharedLoader の本体は shared module（MP-4b PR-7a。Main の turn 単位の cache も使う）。ここは re-export。
import { SharedLoader } from "../../../../electron/shared/readDomain/core/sharedLoader.js";
export { SharedLoader };

const resetHooks: Array<() => void> = [];

/** ターン開始時に破棄すべきキャッシュのリセット関数を登録する（module load 時に 1 回）。 */
export function registerToolTurnReset(reset: () => void): void {
  resetHooks.push(reset);
}

/** ツールバッチ実行前に呼び、登録済みキャッシュを全て破棄する（runAgentLoop が呼ぶ）。 */
export function beginAgentToolTurn(): void {
  for (const reset of resetHooks) reset();
}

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

const loops = new WeakMap<object, AgentToolLoop>();

export function bindAgentToolLoop(params: unknown, loop: AgentToolLoop) {
  if (typeof params !== "object" || params === null) return () => {};
  const previous = loops.get(params);
  loops.set(params, loop);
  return () => {
    if (previous) loops.set(params, previous);
    else loops.delete(params);
  };
}

export function agentToolLoopOf(params: object): AgentToolLoop | undefined {
  return loops.get(params);
}

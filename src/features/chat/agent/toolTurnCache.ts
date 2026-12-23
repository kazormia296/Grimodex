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
import { SharedLoader } from "@/../electron/shared/readDomain/core/sharedLoader";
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
 * 共有キャッシュとは別に、1 回のループでモデルに渡した出来事の版と、どの欄まで渡したか
 * （`full` は全部、false は一覧だけ）を持つ。
 */
export interface AgentToolLoop {
  beginBatch(): void;
  /** `fullPrefix` まで会話に積めた時だけ、全部の欄を渡した扱いにする。 */
  observe(
    id: string,
    version: number,
    prefix: string,
    fullPrefix?: string,
  ): void;
  deliver(content: string): void;
  commit(): void;
  /** `created` は自分で作った出来事。更新では欄の区分を変えない。 */
  noteWritten(id: string, version: number, created?: boolean): void;
  forget(id: string): void;
  versionFor(id: string): number | undefined;
  /** 前の応答までに全部の欄を渡した出来事か。 */
  seenInFull(id: string): boolean;
}

interface SeenEvent {
  version: number;
  full: boolean;
}

export function createAgentToolLoop(): AgentToolLoop {
  const seen = new Map<string, SeenEvent>();
  const pending = new Map<string, SeenEvent>();
  const observed: {
    id: string;
    version: number;
    prefix: string;
    fullPrefix?: string;
  }[] = [];
  return {
    beginBatch() {
      observed.length = 0;
      pending.clear();
    },
    observe(id, version, prefix, fullPrefix) {
      observed.push({ id, version, prefix, fullPrefix });
    },
    deliver(content) {
      for (const { id, version, prefix, fullPrefix } of observed) {
        if (!content.startsWith(prefix)) continue;
        const full = fullPrefix !== undefined && content.startsWith(fullPrefix);
        const previous = pending.get(id);
        // 版は小さい方を使い、区分はその版の観測から取る。
        if (!previous || version < previous.version) {
          pending.set(id, { version, full });
        } else if (version === previous.version && full) {
          previous.full = true;
        }
      }
      observed.length = 0;
    },
    commit() {
      // 一覧だけの観測では、表にある出来事の版を進めない。
      for (const [id, event] of pending) {
        if (event.full || !seen.has(id)) seen.set(id, event);
      }
      pending.clear();
    },
    noteWritten(id, version, created = false) {
      const full = created || !!seen.get(id)?.full || !!pending.get(id)?.full;
      seen.set(id, { version, full });
      pending.delete(id);
    },
    forget(id) {
      seen.delete(id);
      pending.delete(id);
    },
    versionFor(id) {
      // 同じ応答で読みと書込みが並ぶときは、既に渡した版を優先する。
      return (seen.get(id) ?? pending.get(id))?.version;
    },
    seenInFull(id) {
      return seen.get(id)?.full === true;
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

import { parseAliases } from "./codexMatcher";

/**
 * Codex の **内部整合性** チェック (本文を見ない、Codex データ自身の食い違い検出)。
 *
 * 既存の consistency post-effect は「本文 × Codex 正本」の矛盾を見るが、Codex 内部
 * (別名の衝突・リレーションの重複/自己参照) は対象外。本モジュールはその空白を埋める
 * 純関数群で、AI も DB 書き込みも使わない即時の book-keeping として動く。
 *
 * 注意 (リレーション): codex_relations は単方向 1 レコードだが、`expandCodexRelationsBFS`
 * がビジネスロジック上は双方向グラフとして扱う。relation type に対称/非対称の
 * メタデータが無いため「A→B はあるが B→A が無い = 非対称」を矛盾と判定するのは
 * 誤検出になる (全 relation が該当してしまう)。よって検出するのは曖昧さの無い
 * **重複** (無向ペア+type の二重定義) と **自己参照** (from===to) のみ。
 */

/** 別名衝突: 同じ表記 (正規化後) が複数エントリに属する。 */
export interface AliasCollisionIssue {
  kind: "alias-collision";
  /** 正規化後の表記 (照合キー)。 */
  normalized: string;
  /** 衝突している元表記 (entryId → そのエントリでの該当表記。表示用)。 */
  surfaces: { entryId: string; surface: string }[];
}

/** 同一ペア (無向) + type に複数レコード = 冗長な重複リレーション。 */
export interface DuplicateRelationIssue {
  kind: "duplicate-relation";
  relationType: string;
  /** 関係する 2 エントリ (id 昇順)。 */
  entryIds: [string, string];
  count: number;
}

/** from === to の自己参照リレーション。 */
export interface SelfRelationIssue {
  kind: "self-relation";
  relationType: string;
  entryId: string;
}

export type CodexIntegrityIssue =
  | AliasCollisionIssue
  | DuplicateRelationIssue
  | SelfRelationIssue;

export interface IntegrityEntryInput {
  id: string;
  name: string;
  aliases?: string[] | string | null;
  /** 照合から除外する表記。衝突報告からは外さない（matcher は位置単位でしか除外しないため。checkAliasCollisions の注記を参照）。 */
  excludedAliases?: string[] | string | null;
}

export interface IntegrityRelationInput {
  fromCodexId: string;
  toCodexId: string;
  relationType: string;
}

/**
 * 照合キーの正規化。codexMatcher は patternMap を `.toLowerCase()` でキー化するので
 * (Latin は大文字小文字無視・CJK は no-op)、それに合わせる。保存時に UI 側で trim
 * 済みだが、念のため trim も行う。
 */
export function normalizeSurface(s: string): string {
  // NFC で合成形/分解形を統一 (見た目が同一の名前を取りこぼさない)。
  return s.trim().toLowerCase().normalize("NFC");
}

/**
 * 名前・別名が複数エントリにまたがって重複する箇所を検出する。matcher はこの重複を
 * 黙って先勝ちで畳む (= 後勝ちのエントリは自動検出されなくなり、AI 文脈にも誤った
 * エントリが注入されうる) ため、作者に可視化する価値がある。
 */
export function checkAliasCollisions(
  entries: IntegrityEntryInput[],
): AliasCollisionIssue[] {
  // normalized -> (entryId -> 代表 surface)
  const byNorm = new Map<string, Map<string, string>>();
  for (const entry of entries) {
    const surfaces = [entry.name, ...parseAliases(entry.aliases)];
    // excludedAliases では衝突報告を抑制しない。matcher は除外を *位置単位* でしか
    // 適用しない (除外文字列がその span を丸ごと覆う箇所だけ一致を落とす) ため、除外
    // 表記でも大半の位置では実行時に一致する。ここで黙って外すと本物の衝突を隠して
    // しまう (false negative)。best-effort の可視化として報告し、判断は作者に委ねる。
    const seenForEntry = new Set<string>();
    for (const surface of surfaces) {
      if (typeof surface !== "string") continue;
      const norm = normalizeSurface(surface);
      if (!norm) continue;
      // 同一エントリ内の重複は自己衝突を生まないよう 1 回だけ計上。
      if (seenForEntry.has(norm)) continue;
      seenForEntry.add(norm);
      let m = byNorm.get(norm);
      if (!m) {
        m = new Map();
        byNorm.set(norm, m);
      }
      if (!m.has(entry.id)) m.set(entry.id, surface);
    }
  }

  const issues: AliasCollisionIssue[] = [];
  for (const [normalized, m] of byNorm) {
    if (m.size < 2) continue;
    issues.push({
      kind: "alias-collision",
      normalized,
      surfaces: [...m.entries()].map(([entryId, surface]) => ({
        entryId,
        surface,
      })),
    });
  }
  issues.sort((a, b) => a.normalized.localeCompare(b.normalized));
  return issues;
}

/**
 * 重複リレーション (無向ペア+type の二重定義) と自己参照リレーションを検出する。
 */
export function checkRelationDuplicates(
  relations: IntegrityRelationInput[],
): (DuplicateRelationIssue | SelfRelationIssue)[] {
  // 区切り文字はインメモリ Map キー構築の一時用途のみ。UUID の entryId と小文字化した
  // relationType には現れない印字可能文字を使う (生 NUL はファイルを git バイナリ化する)。
  const SEP = "|";
  const selfSeen = new Set<string>();
  const selfIssues: SelfRelationIssue[] = [];
  const pairs = new Map<
    string,
    { entryIds: [string, string]; relationType: string; count: number }
  >();

  for (const r of relations) {
    // type は照合キーのみ小文字化 (大文字小文字違いの重複を取りこぼさない)。
    // 表示用には元の relationType を保持する。
    const typeKey = r.relationType.toLowerCase();
    if (r.fromCodexId === r.toCodexId) {
      const key = `${r.fromCodexId}${SEP}${typeKey}`;
      if (!selfSeen.has(key)) {
        selfSeen.add(key);
        selfIssues.push({
          kind: "self-relation",
          relationType: r.relationType,
          entryId: r.fromCodexId,
        });
      }
      continue;
    }
    const pair: [string, string] =
      r.fromCodexId < r.toCodexId
        ? [r.fromCodexId, r.toCodexId]
        : [r.toCodexId, r.fromCodexId];
    const key = `${pair[0]}${SEP}${pair[1]}${SEP}${typeKey}`;
    const existing = pairs.get(key);
    if (existing) existing.count += 1;
    else
      pairs.set(key, {
        entryIds: pair,
        relationType: r.relationType,
        count: 1,
      });
  }

  const dupIssues: DuplicateRelationIssue[] = [];
  for (const v of pairs.values()) {
    if (v.count >= 2) {
      dupIssues.push({
        kind: "duplicate-relation",
        relationType: v.relationType,
        entryIds: v.entryIds,
        count: v.count,
      });
    }
  }

  selfIssues.sort(
    (a, b) =>
      a.entryId.localeCompare(b.entryId) ||
      a.relationType.localeCompare(b.relationType),
  );
  dupIssues.sort(
    (a, b) =>
      a.entryIds[0].localeCompare(b.entryIds[0]) ||
      a.entryIds[1].localeCompare(b.entryIds[1]) ||
      a.relationType.localeCompare(b.relationType),
  );
  return [...selfIssues, ...dupIssues];
}

/** 別名衝突 + リレーション問題を結合した内部整合レポート。 */
export function computeCodexIntegrityIssues(args: {
  entries: IntegrityEntryInput[];
  relations: IntegrityRelationInput[];
}): CodexIntegrityIssue[] {
  return [
    ...checkAliasCollisions(args.entries),
    ...checkRelationDuplicates(args.relations),
  ];
}

/**
 * 各 issue の安定キー。dismiss (非表示) の永続化キー兼 React の list key。
 *
 * issue は entries/relations から都度再計算される揮発データなので、同じ問題に対し
 * 常に同じ文字列を返すことが「非表示にした指摘を再描画後も非表示に保つ」ための前提。
 * - alias-collision: 正規化表記 (entry の改名や 3 件目の参加でも同一表記なら不変)。
 * - duplicate-relation: 昇順 entryId ペア + type。
 * - self-relation: entryId + type。
 * キーはセット等価判定にしか使わないため、内部の区切り文字が値に含まれても無害。
 */
export function integrityIssueKey(issue: CodexIntegrityIssue): string {
  switch (issue.kind) {
    case "alias-collision": {
      // 参加エントリ id (昇順) も畳み込む。normalized だけだと、衝突を解消したあとに
      // 別のエントリが同じ表記を再利用したとき、過去の非表示が「無関係な新しい衝突」へ
      // 黙って適用されてしまう。entry id は UUID で再利用されないので、id まで含めれば
      // 「同じ表記を共有する同じ顔ぶれ」だけを一意に識別できる。
      const ids = issue.surfaces
        .map((s) => s.entryId)
        .slice()
        .sort();
      return `alias:${issue.normalized}:${ids.join("|")}`;
    }
    // relationType は照合キーと同じく小文字化して畳み込む。checkRelationDuplicates は
    // 大文字小文字違いを同一視して重複判定する一方、表示用に *元のケース* を保持する
    // ため、そのままキーにすると再計算で先勝ちのケースが変わったときにキーが揺れて
    // (= 非表示にした指摘が再表示されて) しまう。
    case "duplicate-relation":
      return `dup:${issue.entryIds.join("|")}:${issue.relationType.toLowerCase()}`;
    case "self-relation":
      return `self:${issue.entryId}:${issue.relationType.toLowerCase()}`;
  }
}

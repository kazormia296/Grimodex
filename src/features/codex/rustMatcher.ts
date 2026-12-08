import { isElectron } from "@/lib/shell";
import { invoke, isTauri } from "@/lib/tauri";
import {
  isProjectLoading,
  whenProjectLoadDone,
} from "@/features/project/projectLoadGate";
import {
  createCodexMatcher,
  findMentionedEntries,
  type CodexMatch,
  type CodexMatchTarget,
} from "./codexMatcher";

// ---------------------------------------------------------------------------
// Native matcher availability
// ---------------------------------------------------------------------------

/**
 * ネイティブ (Rust) Aho-Corasick マッチャが使えるシェルか。Electron 移行
 * Phase 3 バッチ1c で codex_rebuild_matcher / codex_match_text が napi に
 * 載ったため、`__TAURI_INTERNALS__` 判定を `isTauri() || isElectron()` に
 * 拡張（supportsTrashBin / supportsNativeExport と同作法）。非対応シェルは
 * 従来どおり JS マッチャ (createCodexMatcher) にフォールバックする。
 */
function supportsNativeMatcher(): boolean {
  return isTauri() || isElectron();
}

// ---------------------------------------------------------------------------
// 項目の組と、native の照合器の鍵
// ---------------------------------------------------------------------------

// native は項目の組ごとに照合器を持ち、照合は鍵で指名する。ここは「組 → 鍵」の覚え。
// 約束ごと覚えるので、作り直しの途中の呼び手は同じ約束を待つ。失敗した約束は捨てる。
// native から無くなった鍵（作業場の開き直し、追い出し）は、照合の拒否で分かる。
const MAX_REMEMBERED_SETS = 16;
const MATCH_ATTEMPTS = 3;
const matcherKeys = new Map<string, Promise<string>>();
let pendingEntries: CodexMatchTarget[] | null = null;
let pendingFlush: Promise<void> | null = null;

function hashEntries(entries: CodexMatchTarget[]): string {
  return entries
    .map(
      (e) =>
        `${e.id}:${e.name}:${e.type}:${JSON.stringify(e.aliases ?? [])}:${JSON.stringify(e.excludedAliases ?? [])}`,
    )
    .join("|");
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function forgetMatcherKey(hash: string, key: Promise<string>): void {
  if (matcherKeys.get(hash) === key) matcherKeys.delete(hash);
}

function toRustEntries(entries: CodexMatchTarget[]) {
  return entries.map((e) => ({
    id: e.id,
    name: e.name,
    entryType: e.type,
    aliases: Array.isArray(e.aliases)
      ? (e.aliases as string[])
      : e.aliases
        ? (JSON.parse(e.aliases as string) as string[])
        : [],
    excludedAliases: Array.isArray(e.excludedAliases)
      ? (e.excludedAliases as string[])
      : e.excludedAliases
        ? (JSON.parse(e.excludedAliases as string) as string[])
        : [],
  }));
}

/** この組の照合器の鍵。覚えが無ければ、native に組み立てを頼む。 */
function matcherKeyFor(entries: CodexMatchTarget[]): {
  hash: string;
  key: Promise<string>;
} {
  const hash = hashEntries(entries);
  const remembered = matcherKeys.get(hash);
  if (remembered) return { hash, key: remembered };
  const key = invoke<string>("codex_rebuild_matcher", {
    entries: toRustEntries(entries),
  });
  matcherKeys.set(hash, key);
  if (matcherKeys.size > MAX_REMEMBERED_SETS) {
    matcherKeys.delete(matcherKeys.keys().next().value!);
  }
  void key.catch(() => forgetMatcherKey(hash, key));
  return { hash, key };
}

async function invokeRebuildMatcher(
  entries: CodexMatchTarget[],
): Promise<void> {
  await matcherKeyFor(entries).key;
}

async function flushPendingRebuild(): Promise<void> {
  if (!pendingEntries || isProjectLoading()) return;
  const entries = pendingEntries;
  pendingEntries = null;
  await invokeRebuildMatcher(entries);
}

/**
 * Build the Rust-side Aho-Corasick matcher for the given entries.
 * Skips the IPC call when this entry set already has a key.
 * Falls back to a no-op when no native matcher is available (browser / test env).
 */
export async function rebuildMatcher(
  entries: CodexMatchTarget[],
): Promise<void> {
  if (!supportsNativeMatcher()) return;

  if (isProjectLoading()) {
    pendingEntries = entries;
    if (!pendingFlush) {
      pendingFlush = whenProjectLoadDone()
        .then(() => flushPendingRebuild())
        .finally(() => {
          pendingFlush = null;
        });
    }
    return pendingFlush;
  }

  await invokeRebuildMatcher(entries);
}

/**
 * Match `text` against the Rust matcher built for exactly these `entries`.
 * Falls back to the JS `createCodexMatcher` when no native matcher is available.
 *
 * Throws when the native side still has no matcher for this set after
 * rebuilding. An empty result would read as "nothing is mentioned" and make the
 * scene scan delete its links.
 */
export async function matchText(
  text: string,
  entries: CodexMatchTarget[],
  excludeEntryIds: string[] = [],
): Promise<CodexMatch[]> {
  if (!supportsNativeMatcher()) {
    const matcher = createCodexMatcher(entries);
    return matcher(text).filter((m) => !excludeEntryIds.includes(m.entryId));
  }
  for (let attempt = 0; attempt < MATCH_ATTEMPTS; attempt++) {
    const { hash, key } = matcherKeyFor(entries);
    const matches = await invoke<CodexMatch[] | null>("codex_match_text", {
      text,
      excludeEntryIds,
      matcherKey: await key,
    });
    if (matches !== null) return matches;
    forgetMatcherKey(hash, key);
  }
  throw new Error("Codex matcher is unavailable for the requested entries");
}

/**
 * Rebuild matcher (if needed) then match, returning deduplicated CodexMatchTarget list.
 * One-shot wrapper for callers that just need "which entries are mentioned".
 */
export async function findMentionedEntriesAsync(
  text: string,
  entries: CodexMatchTarget[],
): Promise<CodexMatchTarget[]> {
  if (!text || entries.length === 0) return [];

  if (!supportsNativeMatcher()) {
    return findMentionedEntries(text, entries);
  }

  await rebuildMatcher(entries);
  const matches = await matchText(text, entries);

  const seen = new Set<string>();
  const result: CodexMatchTarget[] = [];
  for (const m of matches) {
    if (!seen.has(m.entryId)) {
      seen.add(m.entryId);
      const entry = entries.find((e) => e.id === m.entryId);
      if (entry) result.push(entry);
    }
  }
  return result;
}

import { useState } from "react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { Sparkles, Loader2 } from "lucide-react";
import { SettingSection } from "../components/SettingSection";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { blockIfUnlicensed } from "@/features/license/gate";
import { debugLog, errorDetail } from "@/lib/debugLog";
import {
  getCodexEntry,
  listCodexEntriesForReadings,
  updateCodexEntry,
  type CodexEntry,
} from "@/features/codex/api";
import { announceOwnWrite } from "@/features/codex/announceOwnWrite";
import { CodexEntryWriteUnverifiedError } from "@/features/codex/entryExclusion";
import { parseAliases } from "@/features/codex/codexMatcher";
import {
  parseReadings,
  serializeReadings,
  surfacesForEntry,
  needsAiReading,
  type ReadingMap,
} from "@/features/codex/reading";
import {
  inferReadings,
  listYomiHiddenIds,
  YOMI_MAX_ENTRIES,
} from "@/features/codex/codexYomi";
import { listCodexTypes } from "@/features/codex/typeApi";
import { useCodexStore } from "@/features/codex/codexStore";
import { isCodexContextModeHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";
import { returnedWrittenVersionOf } from "@/features/codex/writtenVersion";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { isJapaneseProjectLanguage } from "@/features/ime/language";

interface WorkItem {
  id: string;
  category: string;
  surfaces: string[]; // 読み未設定の漢字表記（保存の前に読み直す）
}

/** 推定の読み 1 つ（表記と読み）。 */
interface EstimatedReading {
  surface: string;
  yomi: string;
}

/** 1 項目の保存の結果。件数は読みの数（表記の数）。 */
interface EntrySave {
  /** 書込みを呼んだか（書けたかどうかとは別。書けた後の画面の読み直しに使う）。 */
  attempted: boolean;
  /** 書けた読みの数。 */
  written: number;
  /** 保存できなかった読みの数（版の不一致と保存の失敗だけ）。 */
  failed: number;
  /** 書けたかどうかを確かめられなかった読みの数。件数には入れず、成功の文も出さない。 */
  unconfirmed: number;
  /** 詳細欄に知らせる版。読みの件数を確認できなくても、書込みが返した版は残す。 */
  version?: number;
  row?: CodexEntry;
}

/** 件数にも入れず、書きもしない項目（消えた・AI に秘匿・既に読みがある・名前が変わった）の結果。 */
const SKIPPED: EntrySave = {
  attempted: false,
  written: 0,
  failed: 0,
  unconfirmed: 0,
};

/** 書けた項目。詳細欄へ知らせる時に使う。 */
interface SavedEntry {
  id: string;
  version: number;
  row?: CodexEntry;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

/**
 * 1 項目の推定の読みを保存する。保存の直前に項目を読み直し、今の読みの空の表記にだけ足す。
 * 読んだ版を baseVersion で渡すので、読んだ後に別の書込みがあれば版が合わず、保存できなかった分に数える。
 * 読んだ後に AI へ秘匿された項目と消えた項目は書かず、件数にも入れない。
 */
async function saveEstimatedReadings(
  projectId: string,
  id: string,
  list: ReadonlyArray<EstimatedReading>,
): Promise<EntrySave> {
  let base: CodexEntry;
  try {
    const fresh = await getCodexEntry(projectId, id);
    if (!fresh || isCodexContextModeHiddenFromAi(fresh.contextMode))
      return SKIPPED;
    // 送信前と同じ判定。判定に失敗したら書かない（fail-closed）。
    if ((await listYomiHiddenIds([id], projectId)).has(id)) return SKIPPED;
    base = fresh;
  } catch (err) {
    debugLog.error("ReadingsBackfill", "read failed", errorDetail(err));
    // 読めなかった項目は、書けたかどうかを確かめられない。件数には入れず、成功の文も出さない。
    return {
      attempted: false,
      written: 0,
      failed: 0,
      unconfirmed: list.length,
    };
  }
  const next = parseReadings(base.readings);
  // 読んだ時点の名前・別名の表記にだけ足す（改名や別名の削除の後の表記には足さない）。
  const surfaces = new Set(
    surfacesForEntry(base.name, parseAliases(base.aliases)),
  );
  const added: EstimatedReading[] = [];
  for (const { surface, yomi } of list) {
    if (!surfaces.has(surface) || (next[surface]?.length ?? 0)) continue;
    next[surface] = [yomi];
    added.push({ surface, yomi });
  }
  if (added.length === 0) return SKIPPED;
  return writeEstimatedReadings(projectId, id, base, next, added);
}

/**
 * 読みを一度書く。戻り値が無い（0 行マッチ = 項目が消えた）時は件数に入れない。
 * 応答が失敗しても書込みは済んでいたことがあるので、行を読み直して確かめてから数える。
 */
async function writeEstimatedReadings(
  projectId: string,
  id: string,
  base: CodexEntry,
  next: ReadingMap,
  added: ReadonlyArray<EstimatedReading>,
): Promise<EntrySave> {
  const baseVersion = base.version;
  let saved: Awaited<ReturnType<typeof updateCodexEntry>>;
  try {
    saved = await updateCodexEntry(
      projectId,
      id,
      { readings: serializeReadings(next) },
      { baseVersion },
    );
  } catch (err) {
    debugLog.error("ReadingsBackfill", "save failed", errorDetail(err));
    const result = await confirmAfterFailedWrite(
      projectId,
      id,
      baseVersion,
      added,
    );
    if (
      result.unconfirmed > 0 &&
      err instanceof CodexEntryWriteUnverifiedError &&
      err.id === id &&
      err.version === baseVersion + 1
    ) {
      // 確認を読めない時だけ、照合した行に送った読みと確定した版を載せる。削除を確認できた時は載せない。
      return {
        ...result,
        version: err.version,
        row: {
          ...base,
          readings: serializeReadings(next),
          version: err.version,
        },
      };
    }
    return result;
  }
  // 戻り値 undefined = 0 行マッチ (実行中に対象が削除された等) = 未永続化。
  // written には数えない。
  if (!saved) return { attempted: true, written: 0, failed: 0, unconfirmed: 0 };
  const version = returnedWrittenVersionOf(saved);
  return {
    attempted: true,
    written: added.length,
    failed: 0,
    unconfirmed: 0,
    version: version === baseVersion + 1 ? version : undefined,
    row: saved,
  };
}

/**
 * 書込みの応答が失敗した後、行を読み直して、この書込みが版を一つ進め、送った読みが入っているかを確かめる。
 * 入っていれば書けた分として数える（書込みの後の読み直しだけが失敗した時）。版が合わない・読みが入らない時は、
 * 版の不一致か保存の失敗なので、保存できなかった分に数える。読み直せない時は、書けたかどうかが分からない。
 * 保存できなかった件数には入れず、成功の文も出さない（unconfirmed）。
 */
async function confirmAfterFailedWrite(
  projectId: string,
  id: string,
  baseVersion: number,
  added: ReadonlyArray<EstimatedReading>,
): Promise<EntrySave> {
  let after: CodexEntry | undefined;
  try {
    after = await getCodexEntry(projectId, id);
  } catch (err) {
    debugLog.error("ReadingsBackfill", "confirm failed", errorDetail(err));
    return {
      attempted: true,
      written: 0,
      failed: 0,
      unconfirmed: added.length,
    };
  }
  // 読み直すと項目が無い時は、書けた分にも保存できなかった分にも数えない。
  if (!after) return { attempted: true, written: 0, failed: 0, unconfirmed: 0 };
  const stored = parseReadings(after.readings);
  if (
    after.version === baseVersion + 1 &&
    added.every(({ surface, yomi }) => stored[surface]?.[0] === yomi)
  ) {
    return {
      attempted: true,
      written: added.length,
      failed: 0,
      unconfirmed: 0,
      version: after.version,
      row: after,
    };
  }
  return { attempted: true, written: 0, failed: added.length, unconfirmed: 0 };
}

/**
 * 開いている Codex パネルへ、書けた分を映す。entries を読み直し、選択中エントリを新しいオブジェクトへ張り替えるのに加えて、
 * 書けた行ごとに版を知らせる。詳細欄は知らせを受けると、読んだ版を照合の基準に
 * 進めて表示の読みを入れ替えるので、知らせるのは、表示の行の版が書いた版と一致する時だけにする。
 * 一致しない時は知らせず、詳細欄は版の照合で保存を拒む側に残る（古い表示のまま保存はしない）。
 */
async function reloadPanelAfterWrite(
  projectId: string,
  saved: ReadonlyArray<SavedEntry>,
): Promise<boolean> {
  let loaded = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (getCurrentProjectId() !== projectId) return true;
    try {
      // 進行中の読み（書込みの前の一覧）に相乗りせず、書込みの後の一覧を読む。
      await useCodexStore.getState().loadEntries({
        propagateError: true,
        afterWrite: () => getCurrentProjectId() === projectId,
      });
      loaded = getCurrentProjectId() === projectId;
      if (loaded) break;
    } catch (err) {
      debugLog.error("ReadingsBackfill", "reload failed", errorDetail(err));
    }
  }
  if (getCurrentProjectId() !== projectId) return true;
  const s2 = useCodexStore.getState();
  const sel = s2.selectedEntry;
  const inList = sel && s2.entries.find((entry) => entry.id === sel.id);
  // 絞り込みや検索で一覧から外れた行も、全件の照合用データには残る。
  const deleted =
    sel &&
    !inList &&
    loaded &&
    s2.completionTargetsProjectId === projectId &&
    !s2.completionTargets.some((entry) => entry.id === sel.id);
  if (sel?.projectId === projectId && !deleted) {
    // 一覧の行と書込みが返した行は、読み直しの後の別の書込みより古いことがある。版が新しい行を残す
    // （同じ版なら一覧の行）。絞り込みで一覧に無い行は、書込みが返した行を候補にする。
    let next: CodexEntry = sel;
    const written = saved.find((s) => s.id === sel.id)?.row;
    for (const candidate of [written, inList]) {
      if (
        candidate?.projectId === projectId &&
        candidate.version >= next.version
      )
        next = candidate;
    }
    // 表示の行だけを更新し、削除の起点は自分の保存通知で進める。
    if (next !== sel) s2.updateShownSelectedEntry(next);
  }
  const now = useCodexStore.getState();
  for (const { id, version } of saved) {
    if (deleted && sel?.id === id) continue;
    // 詳細欄が受ける行（選択中の行。無ければ一覧の行）の版が、書いた版と一致する時だけ知らせる。
    const shown =
      now.selectedEntry?.id === id
        ? now.selectedEntry
        : now.entries.find((e) => e.id === id);
    if (shown?.projectId === projectId && shown.version === version)
      announceOwnWrite("codex", id, version);
  }
  return loaded;
}

/**
 * 既存 Codex エントリの漢字表記のうち読み未設定のものを AI で一括推定して登録する
 * (docs/Grimodex_IME連携設計書.md §3.3 バックフィル)。エントリ単位で 1 プロンプトに畳み、
 * YOMI_MAX_ENTRIES ごとに逐次実行する。undo 履歴を汚さないため store.update ではなく
 * updateCodexEntry を直呼びする。
 */
export function ReadingsBackfillSection() {
  const { t } = useTranslation();
  const projectLanguage = useSettingsStore((s) => s.projectLanguage);
  const enabled = isJapaneseProjectLanguage(projectLanguage);
  const [running, setRunning] = useState(false);
  const [savedForReload, setSavedForReload] = useState<{
    projectId: string;
    saved: SavedEntry[];
  } | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  });

  const run = async () => {
    if (!enabled) return;
    const projectId = getCurrentProjectId();
    if (!projectId) return;
    if (savedForReload) {
      setRunning(true);
      try {
        if (
          await reloadPanelAfterWrite(
            savedForReload.projectId,
            savedForReload.saved,
          )
        ) {
          setSavedForReload(null);
        }
      } finally {
        setRunning(false);
      }
      return;
    }
    // 先頭で 1 回だけ policy を検査する。ここで弾かないと chunk 毎に
    // inferReadings が blockIfPolicyOff でエラートーストを連発しつつ空 Map を返し、
    // 最後に success(count:0) を出す矛盾トーストになる (レビュー指摘)。
    if (blockIfPolicyOff("knowledgeWrite") || blockIfUnlicensed()) return;
    setRunning(true);
    setProgress({ done: 0, total: 0 });
    // 件数は読みの数。書けた分と、保存できなかった分（版の不一致と保存の失敗だけ）を数える。
    const totals = {
      written: 0,
      failed: 0,
      unconfirmed: 0,
      attempted: false,
      saved: [] as SavedEntry[],
    };
    try {
      const [entries, types] = await Promise.all([
        listCodexEntriesForReadings(projectId),
        listCodexTypes(projectId),
      ]);
      const labelBySlug = new Map(types.map((ty) => [ty.slug, ty.label]));

      const work: WorkItem[] = [];
      for (const e of entries) {
        // AI に秘匿（hidden・不明な mode）の項目は対象外。黙って外す。
        if (isCodexContextModeHiddenFromAi(e.contextMode)) continue;
        const readings = parseReadings(e.readings);
        const surfaces = surfacesForEntry(e.name, parseAliases(e.aliases));
        const need = surfaces.filter(
          (s) => needsAiReading(s) && !(readings[s]?.length ?? 0),
        );
        if (need.length > 0) {
          work.push({
            id: e.id,
            category: labelBySlug.get(e.type) ?? e.type,
            surfaces: need,
          });
        }
      }

      // base は公開でも、Phase が hidden にする項目は `inferReadings` が送信前に黙って落とす
      // （DR-MP4-41）。件数（total）が合わず、残りが全部該当だと毎回 0 件で終わって同じ項目が
      // 対象に戻るので、送信前と同じ判定で、先に work から除く。
      if (work.length > 0) {
        const hiddenIds = await listYomiHiddenIds(
          work.map((w) => w.id),
          projectId,
        );
        if (hiddenIds.size > 0) {
          for (let i = work.length - 1; i >= 0; i--) {
            if (hiddenIds.has(work[i].id)) work.splice(i, 1);
          }
        }
      }

      if (work.length === 0) {
        toast.info(t("codex.readings.backfillNone"));
        return;
      }
      setProgress({ done: 0, total: work.length });

      try {
        for (const batch of chunk(work, YOMI_MAX_ENTRIES)) {
          const byId = new Map(batch.map((w) => [w.id, w]));
          const results = await inferReadings(
            batch.map((w) => ({
              id: w.id,
              category: w.category,
              surfaces: w.surfaces,
            })),
          );
          // 推定結果を各エントリの既存読みへ、空の表記にだけ足して保存する。
          // 保存の直前に項目を読み直し、読んだ版を baseVersion で渡す。
          for (const [id, list] of results) {
            if (!byId.has(id) || list.length === 0) continue;
            const result = await saveEstimatedReadings(projectId, id, list);
            totals.written += result.written;
            totals.failed += result.failed;
            totals.unconfirmed += result.unconfirmed;
            if (result.attempted) totals.attempted = true;
            if (result.version !== undefined) {
              totals.saved.push({
                id,
                version: result.version,
                row: result.row,
              });
            }
          }
          setProgress((p) => ({ ...p, done: p.done + batch.length }));
        }
      } finally {
        // 途中で止まっても、保存できた分は画面に映す。書込みを試みたなら、書けなかった時も読み直す。
        if (totals.attempted) {
          if (!(await reloadPanelAfterWrite(projectId, totals.saved))) {
            setSavedForReload({ projectId, saved: totals.saved });
          }
        }
      }
      // 全部書けた時は今の文のまま。書けなかった読み（版の不一致・保存の失敗）がある時は、その件数を出す。
      // 書けたかどうか確かめられなかった読みがあれば、成功の文は出さない。書けた分が無い時は、件数を入れない失敗の文。
      if (totals.failed === 0 && totals.unconfirmed === 0) {
        toast.success(
          t("codex.readings.backfillDone", { count: totals.written }),
        );
      } else if (totals.written === 0) {
        toast.error(t("codex.readings.backfillFailed"));
      } else if (totals.unconfirmed === 0) {
        toast.warning(
          t("codex.readings.backfillPartial", {
            count: totals.written,
            failed: totals.failed,
          }),
        );
      } else {
        toast.error(
          t("codex.readings.backfillInterrupted", { count: totals.written }),
        );
      }
    } catch (err) {
      debugLog.error("ReadingsBackfill", "run failed", errorDetail(err));
      // 途中で失敗した時は、それまでに書けた件数を出す。書けた分が無ければ、件数を入れない失敗の文。
      toast.error(
        totals.written > 0
          ? t("codex.readings.backfillInterrupted", { count: totals.written })
          : t("codex.readings.backfillFailed"),
      );
    } finally {
      setRunning(false);
    }
  };

  if (!enabled) return null;

  return (
    <SettingSection title={t("codex.readings.backfillTitle")}>
      <p className="mb-2 text-xs text-muted-foreground">
        {t("codex.readings.backfillDesc")}
      </p>
      <button
        type="button"
        data-testid="readings-backfill-run"
        onClick={() => void run()}
        disabled={running}
        className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1 text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
      >
        {running ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Sparkles className="h-3.5 w-3.5" />
        )}
        {running && progress.total > 0
          ? t("codex.readings.backfillRunning", {
              done: progress.done,
              total: progress.total,
            })
          : t(
              savedForReload
                ? "codex.readings.backfillReload"
                : "codex.readings.backfillRun",
            )}
      </button>
    </SettingSection>
  );
}

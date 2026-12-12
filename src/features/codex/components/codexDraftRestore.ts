/**
 * Codex の詳細欄の要約・本文・メモの、保存できなかった下書きの戻し（問 90、
 * DR-M4G-21〜27）。3 欄は 1 つの部品に同居するので、土台と印は欄ごとに持つ。
 */
import i18next from "i18next";
import { toast } from "sonner";
import { useDetachedDraft } from "@/hooks/detachedDrafts";
import {
  AlreadyNotifiedSaveError,
  type useAutoSave,
} from "@/hooks/useAutoSave";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  detailDraftKey,
  type DetailDraftSource,
} from "@/features/editor/document/documentKey";
import type { CodexEntry } from "../api";
import { summaryPlain } from "@/../electron/shared/summaryDocument";

export function summaryDisplay(raw: string | null | undefined): string {
  return summaryPlain(raw ?? "").replace(/\r\n?/g, "\n");
}

export type CodexTextField = "summary" | "content" | "notes";

const FIELDS: readonly CodexTextField[] = ["summary", "content", "notes"];

type Texts = Partial<Pick<CodexEntry, CodexTextField>>;

/** 読み込み時と同じ形にする（本文とメモの `{}` は空）。 */
function textOf(source: Texts, field: CodexTextField): string {
  const raw = source[field] ?? "";
  return field !== "summary" && raw === "{}" ? "" : raw;
}

export interface CodexDraftBase {
  /** 欄ごとの土台：読んだ値か、最後に保存した値。 */
  saved: Record<CodexTextField, string | null>;
  /** null: 書込 receipt を再読が追い越し、生値を特定できなかった。 */
  summaryVersion: number | null;
  /** 自分の receipt または同値を確認した版。別の欄の照合には流用しない。 */
  checked: Partial<Record<CodexTextField, number>>;
  /** 送出したが保存後の行を取得できなかった欄。 */
  uncertain: Map<CodexTextField, number | undefined>;
  /** 中央の「保持」は AutoSave が停止中でも直接書く。 */
  direct: Map<CodexTextField, Promise<unknown>>;
  previous: Map<CodexTextField, CodexDraftBase>;
  superseded: boolean;
  versionFor: (data: Texts, loaded: number) => number;
  matches: (field: CodexTextField, value: string) => boolean;
  /** 戻した下書きで、まだ書けていない欄。書く前に保存先を読む。 */
  restored: Set<CodexTextField>;
  /** この表示で打った欄。打った欄には戻さない。 */
  edited: Set<CodexTextField>;
  /** 部品が外れた。帯は出せない。 */
  retired: boolean;
  /** 保存先を読み直している数。読み直す間は下書きを移さない。 */
  reloading: number;
  load: (
    latest: Texts & { version: number },
    fields?: readonly CodexTextField[],
  ) => void;
  wrote: (data: Texts, version: number, reread?: CodexEntry) => void;
  verify: (
    patch: Texts,
    latest: CodexEntry | undefined,
    version: number,
    current: boolean,
  ) => void;
  prepare: (
    data: Texts,
    version: number,
    summaryIsCurrent: () => boolean,
  ) => Promise<Texts>;
}

export function createCodexDraftBase(
  entry: CodexEntry,
  documentKey: DetailDraftSource,
  read: () => Promise<CodexEntry | undefined>,
): CodexDraftBase {
  const needsCheck = (patch: Texts, field: CodexTextField) =>
    patch[field] !== undefined &&
    (base.restored.has(field) || base.uncertain.has(field));
  const base: CodexDraftBase = {
    saved: {
      summary: entry.summary,
      content: textOf(entry, "content"),
      notes: textOf(entry, "notes"),
    },
    summaryVersion: entry.version,
    checked: {},
    uncertain: new Map(),
    direct: new Map(),
    previous: new Map(),
    superseded: false,
    versionFor(data, loaded) {
      if (Object.keys(data).length !== 1) return loaded;
      const field = FIELDS.find((key) => data[key] !== undefined);
      if (!field) return loaded;
      return Math.max(
        loaded,
        base.uncertain.get(field) ?? base.checked[field] ?? loaded,
      );
    },
    matches(field, value) {
      if (base.uncertain.has(field) || base.previous.has(field)) return false;
      if (field === "summary" && base.summaryVersion === null) return false;
      return (
        (field === "summary"
          ? summaryDisplay(base.saved.summary)
          : base.saved[field]) === value
      );
    },
    restored: new Set(),
    edited: new Set(),
    retired: false,
    reloading: 0,
    load(latest, fields = FIELDS) {
      for (const field of fields) {
        if (field === "summary") base.summaryVersion = latest.version;
        base.saved[field] =
          field === "summary"
            ? (latest.summary ?? null)
            : textOf(latest, field);
        base.restored.delete(field);
        base.uncertain.delete(field);
      }
    },
    wrote(data, version, reread) {
      for (const field of FIELDS) {
        if (data[field] === undefined) continue;
        base.checked[field] = version;
        // 本文・メモの確定値は送信値。概要の raw だけは同じ版の再読が要る。
        if (field === "summary" && reread && reread.version !== version) {
          base.summaryVersion = null;
          base.restored.delete(field);
          base.uncertain.delete(field);
        } else {
          base.load(
            field === "summary" && reread ? reread : { ...data, version },
            [field],
          );
        }
      }
    },
    // 版は項目全体で進むので、欄の値で比べる（DR-M4G-23）。
    async prepare(data, version, summaryIsCurrent) {
      const patch = { ...data };
      if (
        patch.summary !== undefined &&
        (!summaryIsCurrent() ||
          (!base.restored.has("summary") &&
            base.matches("summary", patch.summary ?? "")))
      )
        delete patch.summary;
      if (
        patch.summary !== undefined ||
        FIELDS.some((field) => needsCheck(patch, field))
      )
        base.verify(patch, await read(), version, summaryIsCurrent());
      return patch;
    },
    verify(patch, latest, version, current) {
      if (!current) delete patch.summary;
      const fields = FIELDS.filter((field) => needsCheck(patch, field));
      const sameOwner =
        latest?.id === entry.id && latest.projectId === entry.projectId;
      if (sameOwner) {
        for (const field of fields) {
          // 再読だけが失敗した場合、後から同じ receipt の行を読めれば土台を復旧できる。
          if (latest.version === base.uncertain.get(field)) {
            base.checked[field] = latest.version;
            base.load(latest, [field]);
          }
        }
        if (
          patch.summary !== undefined &&
          latest.version >= Math.max(version, base.summaryVersion ?? version) &&
          summaryDisplay(latest.summary) === patch.summary
        ) {
          delete patch.summary;
          base.load(latest, ["summary"]);
          base.checked.summary = latest.version;
        }
      }
      const moved =
        !sameOwner ||
        (patch.summary !== undefined &&
          (latest.version < version ||
            (latest.version === version &&
              latest.summary !== base.saved.summary))) ||
        fields.some((field) => {
          if (field === "summary")
            return (
              patch.summary !== undefined &&
              (latest.version !== version ||
                base.summaryVersion === null ||
                latest.version < base.summaryVersion ||
                latest.summary !== base.saved.summary)
            );
          const stored = textOf(latest, field);
          return (
            stored !== base.saved[field] && stored !== textOf(patch, field)
          );
        });
      if (!moved) return;
      const message = `codex entry changed since the draft: ${entry.id}`;
      if (base.retired) {
        // 帯は出せないので、版の衝突と同じ文で知らせる（内部の文は画面に出さない）。
        toast.error(i18next.t("codex.store.editConflict"));
        throw new AlreadyNotifiedSaveError(message);
      }
      useExternalWriteStore.getState().pushConflict({
        documentKey: detailDraftKey(documentKey),
        sceneId: entry.id,
        domain: "codex",
        opType: "codex.update",
        entityId: entry.id,
      });
      throw new AlreadyNotifiedSaveError(message);
    },
  };
  return base;
}

/**
 * 1 欄の下書きの預かりと戻し。欄の `useAutoSave` より後に呼ぶ。
 */
export function useCodexFieldDraft(options: {
  ownerKey: string;
  writeTail: { current: Promise<void> };
  ownsDraft: () => boolean;
  field: CodexTextField;
  base: CodexDraftBase;
  autoSave: ReturnType<typeof useAutoSave>;
  value: { current: string };
  canRestore: () => boolean;
  /** 戻した値を表示に入れ、未保存の印を付ける。 */
  show: (value: string) => void;
}): void {
  const { ownerKey, field, base, autoSave, value, canRestore, show } = options;
  const inheritBase = (earlier: CodexDraftBase) => {
    base.saved[field] = earlier.saved[field];
    if (field === "summary") base.summaryVersion = earlier.summaryVersion;
    base.checked[field] = earlier.checked[field];
    if (earlier.uncertain.has(field))
      base.uncertain.set(field, earlier.uncertain.get(field));
  };
  const handle = {
    status: () =>
      base.direct.has(field) ? ("saving" as const) : autoSave.status(),
    flush: async () => {
      await (base.direct.get(field) ?? autoSave.flush());
    },
    cancel: autoSave.cancel,
  };
  useDetachedDraft(`${ownerKey}:${field}`, handle, {
    read: () => ({ value: value.current, base }),
    waitForSave: (source, settled) => {
      const earlier = source.read().base;
      if (earlier === base || !options.ownsDraft()) return;
      base.previous.set(field, earlier);
      const inherit = settled.then(() => {
        base.previous.delete(field);
        if (!options.ownsDraft()) return;
        // 先に入力されていたら、退避元から値は戻さず、比較の土台だけを渡す。
        if (base.edited.has(field) && source.status() === "unsaved")
          source.cancel();
        const version = earlier.checked[field];
        if (
          earlier.uncertain.has(field) ||
          (version !== undefined &&
            version >= (base.checked[field] ?? 0) &&
            (field !== "summary" || version >= (base.summaryVersion ?? 0)))
        )
          inheritBase(earlier);
      });
      options.writeTail.current = Promise.all([
        options.writeTail.current,
        inherit,
      ]).then(() => {});
    },
    canRestore: () =>
      options.ownsDraft() && base.reloading === 0 && canRestore(),
    isEdited: () => base.edited.has(field),
    restore: (draft) => {
      value.current = draft.value;
      inheritBase(draft.base);
      base.restored.add(field);
      // 戻した下書きは手元の文。「保持」で書く側に数える。
      base.edited.add(field);
      show(draft.value);
      autoSave.schedule();
      void autoSave.flush().catch(() => {});
    },
  });
}

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { summaryDisplay } from "@/../electron/shared/summaryDocument";

interface Seen {
  version: number;
  type: string;
  summary: string | null;
}

function seenOf({ version, type, summary }: Seen): Seen {
  return { version, type, summary };
}

export interface PhoneCodexEntry extends Seen {
  id: string;
  name: string;
}

export interface PhoneCodexEntryType {
  value: string;
  label: string;
}

export interface PhoneCodexEntryEdits {
  type?: string;
  summary?: string;
}

function draftEdits(seen: Seen, type: string, summary: string) {
  const edits: PhoneCodexEntryEdits = {};
  if (type !== seen.type) edits.type = type;
  if (summary !== summaryDisplay(seen.summary)) edits.summary = summary;
  return edits.type === undefined && edits.summary === undefined ? null : edits;
}

interface Props {
  entries: readonly PhoneCodexEntry[];
  entryTypes?: readonly PhoneCodexEntryType[];
  selectedEntryId?: string | null;
  onSelectEntry?: (entryId: string) => void;
  onClearSelection?: () => void;
  onLoadEntry?: (entryId: string) => Promise<Seen | undefined>;
  onSaveEntry?: (
    entryId: string,
    edits: PhoneCodexEntryEdits,
    seen: Seen,
    keep?: boolean,
  ) => Promise<
    | { status: "saved"; seen: Seen }
    | { status: "conflict" }
    | { status: "failed" }
  >;
  readOnly?: boolean;
}

export function PhoneCodexNavigator({
  entries,
  entryTypes = [],
  selectedEntryId,
  onSelectEntry,
  onClearSelection,
  onLoadEntry,
  onSaveEntry,
  readOnly = false,
}: Props) {
  const { t } = useTranslation();
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);
  const [typeDraft, setTypeDraft] = useState("");
  const [summaryDraft, setSummaryDraft] = useState("");
  const [seen, setSeen] = useState<Seen | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const isControlled = selectedEntryId !== undefined;
  const selectedId = isControlled ? selectedEntryId : localSelectedId;
  const selected = entries.find((entry) => entry.id === selectedId) ?? null;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const selectedIdRef = useRef(selectedId);
  const saveGenerationRef = useRef(0);
  const savingRef = useRef(false);
  if (selectedIdRef.current !== selectedId) {
    selectedIdRef.current = selectedId;
    saveGenerationRef.current += 1;
    savingRef.current = false;
  }

  useEffect(() => {
    const current = selectedRef.current;
    setSeen(current && seenOf(current));
    setConflict(false);
    setTypeDraft(current?.type ?? "");
    setSummaryDraft(summaryDisplay(current?.summary));
    setSaving(false);
    setSaveError(false);
    return () => {
      saveGenerationRef.current += 1;
    };
  }, [selectedId]);

  // 次の入力までに、欄の表示と保存基準の版を一緒に更新する。
  useLayoutEffect(() => {
    if (
      selected &&
      seen &&
      selected.version > seen.version &&
      !saving &&
      !conflict
    ) {
      // 表示上は同じでも、改行や出典が変わっていれば編集中の基準を進めない。
      if (
        selected.type !== seen.type ||
        (selected.summary ?? "") !== (seen.summary ?? "")
      ) {
        if (draftEdits(seen, typeDraft, summaryDraft)) return;
        setTypeDraft(selected.type);
        setSummaryDraft(summaryDisplay(selected.summary));
      }
      setSeen(seenOf(selected));
    }
  }, [selected, seen, saving, conflict, typeDraft, summaryDraft]);

  const saveEdits = async (action: "save" | "keep" | "reload" = "save") => {
    if (!selected || !seen || !onSaveEntry || savingRef.current) return;
    if (readOnly && action !== "reload") return;
    if (conflict && action === "save") return;
    const entryId = selected.id;
    setSaveError(false);
    const edits =
      action === "reload" ? null : draftEdits(seen, typeDraft, summaryDraft);
    if (!edits && action === "save") return;
    const requestGeneration = saveGenerationRef.current + 1;
    saveGenerationRef.current = requestGeneration;
    savingRef.current = true;
    setSaving(true);
    setReloading(!edits);
    const isCurrent = () =>
      saveGenerationRef.current === requestGeneration &&
      selectedIdRef.current === entryId;
    try {
      if (!edits) {
        const row = await onLoadEntry?.(entryId);
        if (!isCurrent()) return;
        if (!row) return setSaveError(true);
        setSeen(seenOf(row));
        setTypeDraft(row.type);
        setSummaryDraft(summaryDisplay(row.summary));
        setConflict(false);
        return;
      }
      const result = await onSaveEntry(entryId, edits, seen, action === "keep");
      if (!isCurrent()) return;
      if (result.status === "conflict") return setConflict(true);
      if (result.status === "failed") return setSaveError(true);
      setSeen(result.seen);
      setConflict(false);
      setTypeDraft(edits.type ?? result.seen.type);
      setSummaryDraft(edits.summary ?? summaryDisplay(result.seen.summary));
    } catch {
      if (isCurrent()) setSaveError(true);
    } finally {
      if (isCurrent()) {
        savingRef.current = false;
        setSaving(false);
      }
    }
  };

  const typeOptions = [...entryTypes];
  for (const value of [seen?.type, typeDraft]) {
    if (value && !typeOptions.some((option) => option.value === value)) {
      typeOptions.unshift({ value, label: value });
    }
  }

  return (
    <section
      aria-label="Codex"
      data-phone-codex-navigator
      className="grid min-h-full grid-cols-1"
    >
      {!selected && entries.length === 0 && (
        <p className="p-6 text-center text-sm text-muted-foreground">
          {t("mobileWorkspace.surfaces.codex.empty")}
        </p>
      )}
      {!selected && (
        <ul className="m-0 grid list-none gap-1 p-3">
          {entries.map((entry) => (
            <li key={entry.id}>
              <button
                type="button"
                className="min-h-11 w-full rounded border px-3 text-left"
                onClick={() => {
                  if (!isControlled) setLocalSelectedId(entry.id);
                  onSelectEntry?.(entry.id);
                }}
              >
                <span className="block font-medium">{entry.name}</span>
                <small className="text-muted-foreground">{entry.type}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
      {selected && (
        <article className="p-4">
          <button
            type="button"
            className="min-h-11 rounded px-2"
            onClick={() => {
              if (!isControlled) setLocalSelectedId(null);
              onClearSelection?.();
            }}
          >
            ‹ {t("mobileWorkspace.surfaces.codex.back")}
          </button>
          <h1 className="mt-3 text-xl font-semibold">{selected.name}</h1>
          <form
            className="mt-4 grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void saveEdits();
            }}
          >
            <label className="grid gap-1 text-sm font-medium">
              {t("mobileWorkspace.surfaces.codex.type")}
              <select
                aria-label={t("mobileWorkspace.surfaces.codex.type")}
                value={typeDraft}
                onChange={(event) => setTypeDraft(event.target.value)}
                disabled={saving || readOnly}
                className="min-h-11 rounded border bg-background px-3"
              >
                {typeOptions.map((entryType) => (
                  <option key={entryType.value} value={entryType.value}>
                    {entryType.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-sm font-medium">
              {t("mobileWorkspace.surfaces.codex.summary")}
              <textarea
                aria-label={t("mobileWorkspace.surfaces.codex.summary")}
                value={summaryDraft}
                onChange={(event) => setSummaryDraft(event.target.value)}
                disabled={saving || readOnly}
                rows={6}
                className="min-h-32 resize-y rounded border bg-background p-3 font-normal"
              />
            </label>
            {conflict && (
              <div
                role="alert"
                className="grid gap-2 rounded border p-2 text-sm"
              >
                {t("mobileWorkspace.surfaces.codex.conflict")}
                <button
                  type="button"
                  className="min-h-11 rounded border disabled:opacity-50"
                  disabled={saving || readOnly}
                  onClick={() => void saveEdits("keep")}
                >
                  {t("externalWrite.keepMine")}
                </button>
                <button
                  type="button"
                  className="min-h-11 rounded border disabled:opacity-50"
                  disabled={saving}
                  onClick={() => void saveEdits("reload")}
                >
                  {t("externalWrite.reload")}
                </button>
              </div>
            )}
            {saveError && (
              <p role="alert" className="m-0 text-sm text-destructive">
                {t("mobileWorkspace.surfaces.codex.saveFailed")}
              </p>
            )}
            <div className="flex justify-end">
              <button
                type="submit"
                className="min-h-11 rounded bg-primary px-4 font-medium text-primary-foreground disabled:opacity-50"
                disabled={
                  saving || conflict || readOnly || !onSaveEntry || !typeDraft
                }
              >
                {saving && !reloading
                  ? t("mobileWorkspace.surfaces.codex.saving")
                  : t("mobileWorkspace.surfaces.codex.save")}
              </button>
            </div>
          </form>
        </article>
      )}
    </section>
  );
}

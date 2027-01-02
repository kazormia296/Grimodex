import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import i18next from "@/lib/i18n";
import { Bot, Settings, Plus, X, Layers, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { getCodexEntry, type CodexEntry } from "../api";
import { detailValueToPlainText } from "../detailCleanup";
import { usePhaseStore } from "../phaseStore";
import type { CodexEntryPhase } from "../phaseApi";
import type {
  CodexDetailDefinition,
  DetailValueWithDefinition,
} from "../detailApi";
import {
  listDefinitionsByType,
  listValuesByEntry,
  updateDefinition,
} from "../detailApi";
import { DetailDefinitionVersionConflictError } from "../detailOcc";
import { PhaseVersionConflictError } from "../phaseOcc";
import { CodexContentEditor } from "./CodexContentEditor";
import { PinEntryDialog } from "./PinEntryDialog";
import { PhaseCopyNotice } from "./PhaseCopyNotice";
import { ManageFieldsDialog } from "./ManageFieldsDialog";
import { usePhaseOverrideSave } from "./usePhaseOverrideSave";
import { FormFieldSkeletonList } from "@/components/ui/skeleton-patterns";
import { useProjectStore } from "@/features/project/projectStore";
import { registerDetailValues } from "@/features/concurrency/externalWriteFeedRead";
import { subscribeExternalWrites } from "@/features/concurrency/externalWriteListReloads";
import {
  openExternalWriteTargets,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";

import {
  useDetailValueSave,
  type DetailValueBase,
  type DetailValueFieldProps,
} from "./useDetailValueSave";

function TextField(props: DetailValueFieldProps) {
  const { value, editorKey, change, banner } = useDetailValueSave(props);

  return (
    <div
      data-testid={`detail-field-${props.definition.id}`}
      className="space-y-1"
    >
      <CodexContentEditor
        key={editorKey}
        basic
        compact
        content={value || "{}"}
        onContentChange={change}
      />
      {banner}
    </div>
  );
}

function DropdownField(props: DetailValueFieldProps) {
  const { t } = useTranslation();
  const { definition } = props;
  const { value, commit, banner } = useDetailValueSave(props);
  const options = parseDropdownOptions(definition.fieldConfig);

  return (
    <div data-testid={`detail-field-${definition.id}`} className="space-y-1">
      <select
        data-testid={`detail-field-dropdown-${definition.id}`}
        value={value}
        onChange={(e) => commit(e.target.value)}
        className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm"
      >
        <option value="">{t("codex.detail.selectPlaceholder")}</option>
        {options.map((opt) => (
          <option key={opt} value={opt}>
            {opt}
          </option>
        ))}
      </select>
      {banner}
    </div>
  );
}

interface ReferenceFieldProps extends DetailValueFieldProps {
  projectId: string;
}

function ReferenceField(props: ReferenceFieldProps) {
  const { t } = useTranslation();
  const { definition, projectId } = props;
  const { value: refId, commit, banner } = useDetailValueSave(props);
  const [resolvedName, setResolvedName] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const name = resolvedName?.id === refId ? resolvedName.name : refId;

  // 保存されているのは entry ID。表示用に名前を解決する。
  // 未解決時は選択直後の楽観表示を残す。
  // 再読み込みで参照先が変わった時は、今の参照先の名前だけを表示する。
  useEffect(() => {
    if (!refId) {
      setResolvedName(null);
      return;
    }
    let cancelled = false;
    void getCodexEntry(projectId, refId).then((entry) => {
      if (!cancelled && entry) setResolvedName({ id: refId, name: entry.name });
    });
    return () => {
      cancelled = true;
    };
  }, [refId, projectId]);

  const handleSelect = (selected: CodexEntry) => {
    // パレットの FTS5 検索は project スコープを持たないため、ここで弾く
    if (selected.projectId !== projectId) {
      toast.error(t("codex.detail.referenceCrossProject"));
      return;
    }
    setResolvedName({ id: selected.id, name: selected.name });
    setPickerOpen(false);
    commit(selected.id);
  };

  const handleClear = () => {
    setResolvedName(null);
    commit("");
  };

  return (
    <div data-testid={`detail-field-${definition.id}`} className="space-y-1">
      <div ref={anchorRef} className="flex items-center gap-1">
        <button
          type="button"
          data-testid={`detail-field-ref-${definition.id}`}
          onClick={() => setPickerOpen(true)}
          className={`min-w-0 flex-1 truncate rounded-md border border-input bg-background px-2 py-1.5 text-left text-sm hover:bg-accent ${
            refId ? "" : "text-muted-foreground"
          }`}
        >
          {refId ? name : t("codex.detail.selectReference")}
        </button>
        {refId && (
          <button
            type="button"
            data-testid={`detail-field-ref-clear-${definition.id}`}
            onClick={handleClear}
            className="rounded p-1 text-muted-foreground hover:bg-accent"
            title={t("common.delete")}
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </div>
      {banner}
      <PinEntryDialog
        open={pickerOpen}
        anchorRef={anchorRef}
        tabs={["codex"]}
        selectionMode="single"
        selectedId={refId || null}
        title={definition.name}
        onSelect={handleSelect}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  );
}

interface ResolvedDetailValue {
  value: string | null;
  source: Pick<CodexEntryPhase, "id" | "contextModeOverride">;
}

interface DetailFieldRowProps {
  entryId: string;
  definition: CodexDetailDefinition;
  currentValue: string;
  loadedVersion: number | null;
  onValueSaved: (definitionId: string, row: DetailValueBase) => void;
  onToggleContext: (def: CodexDetailDefinition) => Promise<void>;
  /** フェーズプレビュー中の解決値（undefined = このフィールドに上書きなし） */
  previewValue?: string | null;
  /** プレビューモードか（previewValue undefined でも read-only 表示にする） */
  previewMode: boolean;
  /** アクティブフェーズ（非プレビュー時のみ。上書き編集の対象） */
  activePhase: { id: string; label: string; version: number } | null;
  /** activePhase におけるこのフィールドの上書き値（undefined = 上書きなし） */
  overrideValue?: string | null;
  /** 以前の applicable Phase から継承した解決値（undefined = Base を継承） */
  inheritedValue?: ResolvedDetailValue;
  onUpsertOverride: (definitionId: string, value: string | null) => void;
  onDeleteOverride: (definitionId: string) => void;
}

function parseDropdownOptions(fieldConfig: string | null): string[] {
  try {
    const config = JSON.parse(fieldConfig ?? "{}") as { options?: string[] };
    return config.options ?? [];
  } catch {
    return [];
  }
}

function PhaseOverrideEditor({
  entryId,
  definition,
  activePhase,
  overrideValue,
  basePlain,
  onDraftChange,
}: Pick<DetailFieldRowProps, "entryId" | "definition" | "overrideValue"> & {
  activePhase: NonNullable<DetailFieldRowProps["activePhase"]>;
  basePlain: string;
  onDraftChange: (hasDraft: boolean) => void;
}) {
  const { t } = useTranslation();
  const { value, change, commit, flush, banner, hasDraft } =
    usePhaseOverrideSave(
      entryId,
      activePhase.id,
      definition,
      overrideValue,
      activePhase.version,
    );
  // 外で行が消えても、下書きの所有者と帯はこの段階の欄に残す。
  useLayoutEffect(() => onDraftChange(hasDraft), [onDraftChange, hasDraft]);
  if (overrideValue === undefined && !hasDraft) return null;

  return (
    <div className="border-l-2 border-primary pl-2">
      {definition.fieldType === "dropdown" ? (
        <select
          data-testid={`detail-field-override-select-${definition.id}`}
          value={value}
          onChange={(e) => commit(e.target.value)}
          className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm"
        >
          <option value="">{t("codex.detail.selectPlaceholder")}</option>
          {parseDropdownOptions(definition.fieldConfig).map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>
      ) : (
        <input
          type="text"
          data-testid={`detail-field-override-input-${definition.id}`}
          value={value}
          onChange={(e) => change(e.target.value)}
          onBlur={() => void flush().catch(() => {})}
          className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm"
        />
      )}
      {banner}
      {basePlain && (
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          Base: {basePlain}
        </p>
      )}
    </div>
  );
}

function DetailFieldRow({
  entryId,
  definition,
  currentValue,
  loadedVersion,
  onValueSaved,
  onToggleContext,
  previewValue,
  previewMode,
  activePhase,
  overrideValue,
  inheritedValue,
  onUpsertOverride,
  onDeleteOverride,
}: DetailFieldRowProps) {
  const { t } = useTranslation();
  const [draftPhaseId, setDraftPhaseId] = useState<string | null>(null);
  const basePlain = detailValueToPlainText(currentValue);
  const hasOverride = overrideValue !== undefined;
  const showOverride =
    activePhase && (hasOverride || draftPhaseId === activePhase.id);
  const hasInheritedValue = inheritedValue !== undefined;
  const [choosing, setChoosing] = useState(false);
  const source = inheritedValue?.source;
  const needsChoice =
    source?.contextModeOverride === "hidden" && source.id !== activePhase?.id;
  useLayoutEffect(() => {
    setChoosing(false);
  }, [
    activePhase?.id,
    source?.id,
    inheritedValue?.value,
    needsChoice,
    showOverride,
  ]);
  const inheritedPlain = hasInheritedValue
    ? detailValueToPlainText(inheritedValue.value)
    : "";
  const overrideSeed = hasInheritedValue
    ? inheritedValue.value === null
      ? null
      : inheritedPlain
    : basePlain;

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <label className="text-xs font-medium">{definition.name}</label>
        <div className="flex items-center gap-0.5">
          {!previewMode && activePhase && !showOverride && (
            <button
              type="button"
              data-testid={`detail-field-override-add-${definition.id}`}
              onClick={() => {
                if (needsChoice) setChoosing(true);
                else onUpsertOverride(definition.id, overrideSeed);
              }}
              className="rounded p-0.5 text-xs text-muted-foreground hover:bg-accent"
              title={t("codex.detail.overrideForPhase", {
                label: activePhase.label,
              })}
            >
              <Layers className="h-3 w-3" />
            </button>
          )}
          {choosing && needsChoice && !showOverride && (
            <PhaseCopyNotice
              onChoose={(choice) => {
                setChoosing(false);
                if (choice !== "cancel") {
                  onUpsertOverride(
                    definition.id,
                    choice === "copy" ? overrideSeed : "",
                  );
                }
              }}
            />
          )}
          {!previewMode && activePhase && hasOverride && (
            <button
              type="button"
              data-testid={`detail-field-override-remove-${definition.id}`}
              onClick={() => onDeleteOverride(definition.id)}
              className="rounded p-0.5 text-xs text-primary hover:bg-accent"
              title={t("codex.detail.overrideRemove")}
            >
              <RotateCcw className="h-3 w-3" />
            </button>
          )}
          {!previewMode && (
            <button
              type="button"
              data-testid={`detail-include-context-${definition.id}`}
              onClick={() => void onToggleContext(definition)}
              className={`rounded p-0.5 text-xs ${
                definition.includeInContext === 1
                  ? "text-primary"
                  : "text-muted-foreground"
              }`}
              title={
                definition.includeInContext === 1
                  ? t("codex.detail.aiContextEnabled")
                  : t("codex.detail.aiContextDisabled")
              }
            >
              <Bot className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {!previewMode && activePhase && (
        <PhaseOverrideEditor
          key={activePhase.id}
          activePhase={activePhase}
          entryId={entryId}
          definition={definition}
          overrideValue={overrideValue}
          basePlain={basePlain}
          onDraftChange={(hasDraft) =>
            setDraftPhaseId(hasDraft ? activePhase.id : null)
          }
        />
      )}
      {previewMode ? (
        // フェーズプレビュー: 解決値（上書きなしは base）を読み取り専用表示
        <div
          data-testid={`detail-field-preview-${definition.id}`}
          className={
            previewValue !== undefined ? "border-l-2 border-primary pl-2" : ""
          }
        >
          <p className="rounded-md border border-input bg-background px-2 py-1.5 text-sm">
            {(previewValue !== undefined
              ? detailValueToPlainText(previewValue)
              : basePlain) || (
              <span className="text-muted-foreground">
                {t("codex.detail.empty")}
              </span>
            )}
          </p>
          {previewValue !== undefined && basePlain && (
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Base: {basePlain}
            </p>
          )}
        </div>
      ) : showOverride ? null : activePhase && hasInheritedValue ? (
        // The active Phase does not own an override, but an earlier applicable
        // Phase does. Show that effective value without editing the earlier
        // Phase (the Layers button creates a new override on activePhase).
        <div
          data-testid={`detail-field-inherited-${definition.id}`}
          className="border-l-2 border-primary/60 pl-2"
        >
          <p className="rounded-md border border-input bg-background px-2 py-1.5 text-sm">
            {inheritedPlain || (
              <span className="text-muted-foreground">
                {t("codex.detail.empty")}
              </span>
            )}
          </p>
          {basePlain && (
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Base: {basePlain}
            </p>
          )}
        </div>
      ) : (
        <>
          {definition.fieldType === "text" && (
            <TextField
              definition={definition}
              entryId={entryId}
              initial={{ value: currentValue, version: loadedVersion }}
              onSaved={(row) => onValueSaved(definition.id, row)}
            />
          )}
          {definition.fieldType === "dropdown" && (
            <DropdownField
              definition={definition}
              entryId={entryId}
              initial={{ value: currentValue, version: loadedVersion }}
              onSaved={(row) => onValueSaved(definition.id, row)}
            />
          )}
          {definition.fieldType === "codex_reference" && (
            <ReferenceField
              definition={definition}
              entryId={entryId}
              projectId={definition.projectId}
              initial={{ value: currentValue, version: loadedVersion }}
              onSaved={(row) => onValueSaved(definition.id, row)}
            />
          )}
        </>
      )}
    </div>
  );
}

interface DetailsSectionProps {
  entry: CodexEntry;
  /** アクティブフェーズ（DetailsTab から。上書き編集の対象） */
  activePhase?: { id: string; label: string; version: number } | null;
  /** フェーズプレビュー中の解決済み detail 値（null = プレビューでない） */
  previewDetailValues?: ReadonlyMap<string, string | null> | null;
  /** アクティブ時点の Phase-owned 解決値（Base 値は含めない） */
  activeResolvedDetailValues?: ReadonlyMap<string, ResolvedDetailValue> | null;
}

export function DetailsSection(props: DetailsSectionProps) {
  return <EntryDetailsSection key={props.entry.id} {...props} />;
}

function EntryDetailsSection({
  entry,
  activePhase = null,
  previewDetailValues = null,
  activeResolvedDetailValues = null,
}: DetailsSectionProps) {
  const { t } = useTranslation();
  const [loaded, setLoaded] = useState<CodexDetailDefinition[]>([]);
  const [definitions, setDefinitions] = useState<CodexDetailDefinition[]>([]);
  const conflicts = useExternalWriteStore((s) => s.conflicts);
  const phaseId = activePhase?.id;
  useLayoutEffect(() => {
    // 比較が終わる前に定義の再読が済んでも、削除・型変更で下書きの所有者を外さない。
    const drafts = [...openExternalWriteTargets()]
      .filter(({ dirty }) => dirty)
      .map(({ key }) => ({ documentKey: key }));
    setDefinitions((previous) => {
      if (!drafts.length) return loaded;
      const next = new Map(loaded.map((def) => [def.id, def]));
      for (const def of previous) {
        const current = next.get(def.id);
        if (
          current?.fieldType === def.fieldType &&
          (def.fieldType !== "dropdown" ||
            current.fieldConfig === def.fieldConfig)
        )
          continue;
        const owners =
          current?.fieldType === def.fieldType ? conflicts : drafts;
        if (
          owners.some(
            ({ documentKey: key }) =>
              key?.kind === "codex" &&
              key.draftOnly &&
              (key.id === `detail-value:${entry.id}:${def.id}` ||
                (phaseId != null &&
                  key.id === `detail-override:${phaseId}:${def.id}`)),
          )
        ) {
          // 入力欄を残す場合も AI への切替には最新の状態と版を使う。
          next.set(
            def.id,
            current
              ? {
                  ...def,
                  includeInContext: current.includeInContext,
                  version: current.version,
                }
              : def,
          );
        }
      }
      return [...next.values()];
    });
  }, [loaded, conflicts, entry.id, phaseId]);
  const [byValueId, setByValueId] = useState<Map<string, string>>();
  useLayoutEffect(() => {
    if (!byValueId) return;
    return registerDetailValues({
      projectId: entry.projectId,
      entryId: entry.id,
      byValueId,
    });
  }, [entry.projectId, entry.id, byValueId]);
  const [valuesMap, setValuesMap] = useState<Map<string, string>>(new Map());
  const [valueVersions, setValueVersions] = useState(
    new Map<string, number | null>(),
  );
  const [isLoading, setIsLoading] = useState(true);
  const [isManageOpen, setIsManageOpen] = useState(false);
  const projectGenre = useProjectStore(
    (s) => s.projects.find((p) => p.id === entry.projectId)?.genre ?? null,
  );
  const previewMode = previewDetailValues != null;
  const phaseOverrides = usePhaseStore((s) =>
    activePhase ? s.detailOverrides[activePhase.id] : undefined,
  );
  const upsertDetailOverride = usePhaseStore((s) => s.upsertDetailOverride);
  const deleteDetailOverride = usePhaseStore((s) => s.deleteDetailOverride);

  const overrideValueFor = (
    definitionId: string,
  ): string | null | undefined => {
    const override = phaseOverrides?.find(
      (o) => o.definitionId === definitionId,
    );
    return override ? (override.value ?? null) : undefined;
  };

  const latestLoad = useRef<symbol | null>(null);
  const load = useCallback(
    async (refresh = false) => {
      const request = Symbol();
      latestLoad.current = request;
      if (!refresh) setIsLoading(true);
      const result = await Promise.all([
        listDefinitionsByType(entry.projectId, entry.type),
        listValuesByEntry(entry.id),
      ]).catch(() => null);
      if (request !== latestLoad.current) return;
      setIsLoading(false);
      if (!result) {
        toast.error(i18next.t("codex.store.loadFailed"));
        return;
      }
      const [defs, vals] = result;
      setLoaded(defs);
      const map = new Map<string, string>();
      const versions = new Map<string, number>();
      const ids = new Map<string, string>();
      vals.forEach((v: DetailValueWithDefinition) => {
        ids.set(v.value.id, v.value.definitionId);
        map.set(v.value.definitionId, v.value.value ?? "");
        versions.set(v.value.definitionId, v.value.version);
      });
      setByValueId(ids);
      setValuesMap(map);
      setValueVersions(versions);
    },
    [entry.id, entry.projectId, entry.type],
  );

  useEffect(() => {
    void load();
    const unsubscribe = subscribeExternalWrites((events) => {
      if (
        events.some(
          (row) =>
            row.projectId === entry.projectId &&
            row.domain === "codex" &&
            (row.opType.startsWith("detail.definition.") ||
              (row.entityType === "codex_entry" && row.entityId === entry.id)),
        )
      )
        void load(true);
    });
    return () => {
      latestLoad.current = null;
      unsubscribe();
    };
  }, [load, entry.id, entry.projectId]);

  const handleToggleContext = async (def: CodexDetailDefinition) => {
    const newVal = def.includeInContext === 1 ? 0 : 1;
    try {
      const updated = await updateDefinition(
        def.id,
        { includeInContext: newVal },
        { baseVersion: def.version },
      );
      if (!updated) return;
      setLoaded((prev) => prev.map((d) => (d.id === def.id ? updated : d)));
    } catch (error) {
      if (error instanceof DetailDefinitionVersionConflictError) {
        toast.error(t("codex.detail.editConflict"));
      } else {
        throw error;
      }
    }
  };

  const handleUpsertOverride = async (
    definitionId: string,
    value: string | null,
  ) => {
    if (!activePhase) return;
    try {
      await upsertDetailOverride(activePhase.id, definitionId, value, {
        baseVersion: activePhase.version,
      });
    } catch (error) {
      if (error instanceof PhaseVersionConflictError) {
        toast.error(t("phase.editConflict"));
      } else {
        throw error;
      }
    }
  };

  const handleDeleteOverride = async (definitionId: string) => {
    if (!activePhase) return;
    try {
      await deleteDetailOverride(activePhase.id, definitionId, {
        baseVersion: activePhase.version,
      });
    } catch (error) {
      if (error instanceof PhaseVersionConflictError) {
        toast.error(t("phase.editConflict"));
      } else {
        throw error;
      }
    }
  };

  return (
    <div className="space-y-3">
      <div
        data-testid="details-section-header"
        className="flex items-center justify-between"
      >
        <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {t("codex.detail.customDetailsTitle")}
        </span>
        {!previewMode && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              data-testid="details-add-field-button"
              onClick={() => setIsManageOpen(true)}
              className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-accent"
              title={t("codex.detail.addField")}
            >
              <Plus className="h-3 w-3" />
              {t("codex.detail.addField")}
            </button>
            <button
              type="button"
              data-testid="details-manage-button"
              onClick={() => setIsManageOpen(true)}
              className="rounded p-1 text-muted-foreground hover:bg-accent"
              title={t("codex.detail.manageFields")}
            >
              <Settings className="h-3 w-3" />
            </button>
          </div>
        )}
      </div>

      {isLoading ? (
        <FormFieldSkeletonList testId="details-section-loading" />
      ) : definitions.length === 0 ? (
        <p
          data-testid="details-section-empty"
          className="text-xs text-muted-foreground"
        >
          {t("codex.detail.noFields")}
        </p>
      ) : (
        <div className="space-y-3">
          {definitions.map((def) => (
            <DetailFieldRow
              key={def.id}
              entryId={entry.id}
              definition={def}
              currentValue={valuesMap.get(def.id) ?? ""}
              loadedVersion={valueVersions.get(def.id) ?? null}
              onValueSaved={(definitionId, row) => {
                setValuesMap((prev) =>
                  new Map(prev).set(definitionId, row.value ?? ""),
                );
                setValueVersions((prev) =>
                  new Map(prev).set(definitionId, row.version),
                );
              }}
              onToggleContext={handleToggleContext}
              previewMode={previewMode}
              previewValue={
                previewMode && previewDetailValues.has(def.id)
                  ? previewDetailValues.get(def.id)
                  : undefined
              }
              activePhase={previewMode ? null : activePhase}
              overrideValue={previewMode ? undefined : overrideValueFor(def.id)}
              inheritedValue={
                !previewMode &&
                activePhase &&
                overrideValueFor(def.id) === undefined &&
                activeResolvedDetailValues?.has(def.id)
                  ? activeResolvedDetailValues.get(def.id)
                  : undefined
              }
              onUpsertOverride={(definitionId, value) => {
                void handleUpsertOverride(definitionId, value);
              }}
              onDeleteOverride={(definitionId) => {
                void handleDeleteOverride(definitionId);
              }}
            />
          ))}
        </div>
      )}

      <ManageFieldsDialog
        projectId={entry.projectId}
        typeSlug={entry.type}
        typeLabel={entry.type}
        projectGenre={projectGenre}
        open={isManageOpen}
        onClose={() => {
          setIsManageOpen(false);
          void load();
        }}
      />
    </div>
  );
}

import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { isIpcLifecycleCancellation } from "@/lib/tauri";
import { useProjectStore } from "@/features/project/projectStore";
import { ensureChronicleChangeTranslations } from "./chronicleChangeTranslations";
import {
  buildChangeRows,
  readChronicleEventRecordComparison,
  type ChangeNameLookup,
  type ChangeRow,
  type ChronicleEventRecordComparison,
  type SideNames,
} from "./chronicleRecordChange";

ensureChronicleChangeTranslations();

type LoadState =
  | { kind: "idle" }
  | { kind: "ready"; comparison: ChronicleEventRecordComparison | null }
  | { kind: "failed" };

export interface ChronicleRecordComparisonProps {
  eventId: string;
  /** 保存が確定して出来事が変わるたびに変わる値。打鍵中の下書きでは変えず、変わった時だけ読み直す。 */
  revision: string;
  laneOptions: readonly { id: string; name: string }[];
  scenes?: readonly { id: string; title: string }[];
}

const FIELD_LABEL_KEYS = {
  title: "chronicle.changeSince.fieldTitle",
  participants: "chronicle.changeSince.fieldParticipants",
  scenes: "chronicle.changeSince.fieldScenes",
} as const;

/**
 * 詳細欄の「取り込んだ時との違い」（読み取り専用）。
 * 取り込み記録が無い出来事（null）と、違いが無い出来事には何も出さない。読めなかった時は、
 * 違いが無いとは示さず、読み込めなかったことを示す。出来事や版が変わった後の遅い応答は使わない。
 */
export function ChronicleRecordComparison({
  eventId,
  revision,
  laneOptions,
  scenes = [],
}: ChronicleRecordComparisonProps) {
  const { t } = useTranslation();
  const projectId = useProjectStore((s) => s.currentProjectId);
  // 版（revision）が変わると key も変わり、読み直す。key の一致しない応答は使わない。
  const key = projectId ? `${projectId}\n${eventId}\n${revision}` : null;
  const [loaded, setLoaded] = useState<{
    key: string;
    state: LoadState;
  } | null>(null);

  useEffect(() => {
    if (!projectId || key === null) return;
    let current = true;
    readChronicleEventRecordComparison(projectId, eventId).then(
      (comparison) => {
        if (current) setLoaded({ key, state: { kind: "ready", comparison } });
      },
      (error: unknown) => {
        if (!current) return;
        setLoaded({
          key,
          state: isIpcLifecycleCancellation(error)
            ? { kind: "idle" }
            : { kind: "failed" },
        });
      },
    );
    return () => {
      current = false;
    };
  }, [key, projectId, eventId]);

  const untitledScene = t("chronicle.untitledScene");
  const lookup = useMemo<ChangeNameLookup>(
    () => ({
      lanes: new Map<string, string>(
        laneOptions.map((lane): [string, string] => [lane.id, lane.name]),
      ),
      scenes: new Map<string, string>(
        scenes.map((scene): [string, string] => [
          scene.id,
          scene.title.trim() === "" ? untitledScene : scene.title,
        ]),
      ),
    }),
    [laneOptions, scenes, untitledScene],
  );

  // 出来事や版が変わった直後は、前の結果を出さない（key が一致する結果だけを使う）。
  const state = loaded !== null && loaded.key === key ? loaded.state : null;
  if (state === null || state.kind === "idle") return null;
  if (state.kind === "failed") return <ChangeSinceView failed />;
  if (state.comparison === null) return null;
  const rows = buildChangeRows(state.comparison, lookup);
  return rows.length > 0 ? <ChangeSinceView rows={rows} /> : null;
}

export function ChangeSinceView({
  rows = [],
  failed = false,
}: {
  rows?: readonly ChangeRow[];
  failed?: boolean;
}) {
  const { t } = useTranslation();
  const showsNames =
    !failed &&
    rows.some((row) => row.field === "participants" || row.field === "scenes");
  return (
    <section
      data-testid="chronicle-change-since"
      className="rounded-md border border-border bg-card p-2.5 text-xs text-foreground"
    >
      <h3 className="font-medium">{t("chronicle.changeSince.heading")}</h3>
      <p className="mt-1 text-muted-foreground">
        {t("chronicle.changeSince.intro")}
      </p>
      {failed ? (
        <p role="status" className="mt-2">
          {t("chronicle.changeSince.loadFailed")}
        </p>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {rows.map((row, index) => (
            <ChangeRowView key={`${row.field}-${index}`} row={row} />
          ))}
        </ul>
      )}
      {showsNames ? (
        <p className="mt-2 text-muted-foreground">
          {t("chronicle.changeSince.namesNote")}
        </p>
      ) : null}
    </section>
  );
}

function ChangeRowView({ row }: { row: ChangeRow }) {
  const { t } = useTranslation();
  if (row.kind === "notCompared") {
    return (
      <li className="min-w-0 break-words">
        <span>{t("chronicle.changeSince.dateNotCompared")}</span>
      </li>
    );
  }
  if (row.kind === "notEnough") {
    return (
      <li className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium">{t(FIELD_LABEL_KEYS[row.field])}</span>
        <span>{t("chronicle.changeSince.notEnough")}</span>
      </li>
    );
  }
  if (row.kind === "noName") {
    return (
      <li className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium">{t(FIELD_LABEL_KEYS[row.field])}</span>
        <span>{t("chronicle.changeSince.noName")}</span>
      </li>
    );
  }
  if (row.field === "title") {
    const untitledEvent = t("chronicle.untitled");
    return (
      <li className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium">{t(FIELD_LABEL_KEYS.title)}</span>
        <span className="break-words">
          {t("chronicle.changeSince.whenAdded", {
            value: row.then.trim() === "" ? untitledEvent : row.then,
            interpolation: { escapeValue: false },
          })}
        </span>
        <span className="break-words">
          {t("chronicle.changeSince.now", {
            value: row.now.trim() === "" ? untitledEvent : row.now,
            interpolation: { escapeValue: false },
          })}
        </span>
      </li>
    );
  }
  return (
    <li className="flex min-w-0 flex-col gap-0.5">
      <span className="font-medium">{t(FIELD_LABEL_KEYS[row.field])}</span>
      <SideLines side={row.then} label="whenAdded" field={row.field} />
      <SideLines side={row.now} label="now" field={row.field} />
    </li>
  );
}

function SideLines({
  side,
  label,
  field,
}: {
  side: SideNames;
  label: "whenAdded" | "now";
  field: "participants" | "scenes";
}) {
  const { t } = useTranslation();
  const names =
    side.names.length > 0
      ? side.names.join(t("chronicle.changeSince.listSeparator"))
      : side.unknown === 0
        ? t("chronicle.changeSince.none")
        : null;
  const valueKey =
    label === "whenAdded"
      ? "chronicle.changeSince.whenAdded"
      : "chronicle.changeSince.now";
  const unknownKey =
    field === "participants"
      ? "chronicle.changeSince.unknownLanes"
      : "chronicle.changeSince.unknownScenes";
  return (
    <>
      {names !== null ? (
        <span className="break-words">
          {t(valueKey, { value: names, interpolation: { escapeValue: false } })}
        </span>
      ) : null}
      {side.unknown > 0 ? (
        <span className="break-words">
          {t(valueKey, {
            value: t(unknownKey, { number: side.unknown }),
            interpolation: { escapeValue: false },
          })}
        </span>
      ) : null}
    </>
  );
}

import { Suspense, lazy, useState, useEffect } from "react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { invoke } from "@/lib/tauri";
import { useWorkspaceStore } from "@/features/workspace/store";
import { SettingSection } from "../components/SettingSection";
import { SettingRow } from "../components/SettingRow";
import { SettingToggle } from "../components/SettingToggle";
import { SettingSlider } from "../components/SettingSlider";
import { prepareCodexExport } from "../exportUtils";
import { IntegrityCheckSection } from "@/features/workspace/IntegrityCheckDialog";
import { SemanticIndexSection } from "./SemanticIndexSection";
import { BackupRestoreSection } from "./BackupRestoreSection";
import { MountListDialog } from "@/features/external-mount/components/MountListDialog";
import {
  enqueueRescan,
  useRescanStore,
} from "@/features/codex/mentionRescanQueue";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { CapabilityGate } from "@/runtime/runtimeCapabilitiesContext";
import { useChatStore } from "@/features/chat/chatStore";
import { AGENT_RUN_NOTIFY_ENABLED } from "@/application/chat/agentRunNotifyAvailability";
import {
  captureAgentRunEntryAuthority,
  checkAgentRunDeletion,
} from "@/application/chat/agentRunInterruptionEntry";
import { getProjectDataStats, type ProjectDataStats } from "../dataApi";
import { useQuiescenceLeaseActive } from "@/application/lifecycle/useQuiescenceLeaseActive";
import { PROFILE_ACTIVATION_UI_ENABLED } from "@/features/profile-egress/profileActivationAvailability";

// The profile activation item (NIR-1 DA-2 ST3, DR-DA2-32) is a lazy chunk
// requested only while `PROFILE_ACTIVATION_UI_ENABLED` is on. A chunk that
// fails to load draws nothing.
const ProfileActivationSettingsSection = /* @__PURE__ */ lazy(() =>
  import("@/features/profile-egress/ProfileActivationSettingsSection").catch(
    () => ({ default: () => null }),
  ),
);

async function triggerDownload(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function DataCategory() {
  const { t } = useTranslation();
  const workspacePath = useWorkspaceStore((s) => s.activeWorkspacePath);
  const [stats, setStats] = useState<ProjectDataStats | null>(null);
  const [isExportingCodex, setIsExportingCodex] = useState(false);
  const [pendingExport, setPendingExport] = useState<Awaited<
    ReturnType<typeof prepareCodexExport>
  > | null>(null);
  const exportRatio = pendingExport
    ? `(${pendingExport.count}/${pendingExport.count + pendingExport.skipped.length})`
    : "";
  // FTS 再構築 / VACUUM / チャット履歴削除 の実行中フラグ。連打で重い操作を多重発火
  // させないため、ボタンを disabled にし、ハンドラ先頭でも早期 return する。
  const [isRebuildingFts, setIsRebuildingFts] = useState(false);
  const [isVacuuming, setIsVacuuming] = useState(false);
  const [isClearingChat, setIsClearingChat] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmClear, setConfirmClear] = useState<
    | boolean
    | {
        projectId: string;
        isCurrent: () => boolean;
        note: string;
      }
  >(false);
  const [mountDialogOpen, setMountDialogOpen] = useState(false);
  const rescanRunning = useRescanStore((s) => s.isRunning);
  const rescanProgress = useRescanStore((s) => s.progress);
  const rescanTotal = useRescanStore((s) => s.total);
  const clearProjectChatHistory = useChatStore(
    (state) => state.clearProjectChatHistory,
  );
  const lifecycleLocked = useQuiescenceLeaseActive();

  function handleRebuildMentionCache() {
    void enqueueRescan(null);
  }

  useEffect(() => {
    getProjectDataStats(getCurrentProjectId())
      .then(setStats)
      .catch(() => setStats(null));
  }, []);

  async function handleExportCodex() {
    if (isExportingCodex) return;
    setIsExportingCodex(true);
    try {
      const result = pendingExport ?? (await prepareCodexExport());
      setPendingExport(null);
      if (!result.isCurrent()) {
        toast.error(t("settings.data.exportFail"));
        return;
      }
      if (!pendingExport && result.skipped.length > 0) {
        setPendingExport(result);
        if (!result.count) toast.error(t("settings.data.exportFail"));
        return;
      }
      await triggerDownload(
        pendingExport ? "codex.partial.json" : "codex.json",
        result.json,
      );
      const success = t("settings.data.exportSuccess");
      toast.success(pendingExport ? `${success} ${exportRatio}` : success);
    } catch {
      toast.error(t("settings.data.exportFail"));
    } finally {
      setIsExportingCodex(false);
    }
  }

  function openExportDialog() {
    window.dispatchEvent(new CustomEvent("open-export-dialog"));
  }

  async function handleRebuildFts() {
    if (isRebuildingFts) return;
    setIsRebuildingFts(true);
    try {
      await invoke("fts_rebuild");
      toast.success(t("settings.data.ftsSuccess"));
    } catch {
      toast.error(t("settings.data.ftsFail"));
    } finally {
      setIsRebuildingFts(false);
    }
  }

  async function handleVacuum() {
    if (isVacuuming) return;
    setIsVacuuming(true);
    try {
      await invoke("vacuum_database");
      toast.success(t("settings.data.vacuumSuccess"));
    } catch {
      toast.error(t("settings.data.vacuumFail"));
    } finally {
      setIsVacuuming(false);
    }
  }

  async function handleClearChatHistory() {
    if (lifecycleLocked) return;
    if (!confirmClear) {
      if (AGENT_RUN_NOTIFY_ENABLED) {
        if (isClearingChat) return;
        const authority = captureAgentRunEntryAuthority(useChatStore.getState);
        const { projectId, isCurrent } = authority;
        if (!projectId || !isCurrent()) return;
        setIsClearingChat(true);
        try {
          const note = await checkAgentRunDeletion(authority, projectId);
          if (note === null || !isCurrent()) return;
          const confirmation = { projectId, isCurrent, note };
          setConfirmClear(confirmation);
          setTimeout(() => {
            setConfirmClear((current) =>
              current === confirmation ? false : current,
            );
          }, 5000);
        } finally {
          setIsClearingChat(false);
        }
        return;
      }
      setConfirmClear(true);
      setTimeout(() => setConfirmClear(false), 5000);
      return;
    }
    if (isClearingChat) return;
    let projectId: string | undefined;
    if (AGENT_RUN_NOTIFY_ENABLED && typeof confirmClear === "object") {
      if (!confirmClear.isCurrent()) {
        setConfirmClear(false);
        return;
      }
      projectId = confirmClear.projectId;
    }
    setIsClearingChat(true);
    try {
      await clearProjectChatHistory(projectId ?? getCurrentProjectId());
      toast.success(t("settings.data.clearChatSuccess"));
      setConfirmClear(false);
    } catch {
      toast.error(t("settings.data.clearChatFail"));
    } finally {
      setIsClearingChat(false);
    }
  }

  return (
    <div className="p-6">
      {/* Project Info */}
      <SettingSection title={t("settings.data.projectInfo")}>
        <SettingRow label={t("settings.data.savePath")}>
          <span className="max-w-[200px] truncate text-xs text-muted-foreground">
            {workspacePath ?? "—"}
          </span>
        </SettingRow>
        <SettingRow label={t("settings.data.sceneCount")}>
          <span className="text-sm">{stats?.sceneCount ?? "…"}</span>
        </SettingRow>
        <SettingRow label={t("settings.data.totalChars")}>
          <span className="text-sm">
            {stats ? stats.totalChars.toLocaleString() : "…"}
          </span>
        </SettingRow>
      </SettingSection>

      {/* Backup */}
      <SettingSection title={t("settings.data.backup")}>
        <SettingRow label={t("settings.data.autoBackup")}>
          <SettingToggle settingKey="data.autoBackup" defaultValue={true} />
        </SettingRow>
        <SettingRow label={t("settings.data.backupInterval")}>
          <SettingSlider
            settingKey="data.backupInterval"
            min={15}
            max={360}
            step={15}
            defaultValue={60}
            format={(v) => t("settings.data.backupIntervalFormat", { v })}
          />
        </SettingRow>
        <SettingRow label={t("settings.data.maxBackups")}>
          <SettingSlider
            settingKey="data.maxBackups"
            min={1}
            max={50}
            step={1}
            defaultValue={10}
            format={(v) => t("settings.data.maxBackupsFormat", { v })}
          />
        </SettingRow>
        <BackupRestoreSection />
      </SettingSection>

      {/* Revision History */}
      <SettingSection title={t("settings.data.revision")}>
        <SettingRow label={t("settings.data.revisionInterval")}>
          <SettingSlider
            settingKey="revision.autoInterval"
            min={1}
            max={60}
            step={1}
            defaultValue={5}
            format={(v) => t("settings.data.revisionIntervalFormat", { v })}
          />
        </SettingRow>
        <SettingRow label={t("settings.data.revisionKeep")}>
          <SettingSlider
            settingKey="revision.keepCount"
            min={10}
            max={200}
            step={10}
            defaultValue={50}
            format={(v) => t("settings.data.revisionKeepFormat", { v })}
          />
        </SettingRow>
      </SettingSection>

      {/* Export */}
      <CapabilityGate capability="genericProjectTransfer">
        <SettingSection title={t("settings.data.export")}>
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="text-sm">{t("settings.data.exportScenes")}</span>
              <button
                type="button"
                onClick={openExportDialog}
                className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent"
              >
                {t("common.open")}
              </button>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-sm">{t("settings.data.exportCodex")}</span>
              <button
                type="button"
                onClick={handleExportCodex}
                disabled={isExportingCodex || !!pendingExport}
                className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-50"
              >
                Codex JSON
              </button>
            </div>
            {pendingExport && (
              <div className="space-y-2 text-sm">
                <div role="alert" className="text-destructive">
                  <p>
                    {pendingExport.count > 0
                      ? t("import.errorTitle")
                      : t("settings.data.exportFail")}
                  </p>
                  <p>
                    {t("import.generic.skipped")}: {t("import.codexEntries")} (
                    {pendingExport.skipped.length})
                  </p>
                  <ul className="max-h-40 overflow-y-auto break-all">
                    {pendingExport.skipped.map(({ id, name }) => (
                      <li key={id}>
                        <bdi>{name}</bdi> ({id}) — {t("codex.addAlias")}
                      </li>
                    ))}
                  </ul>
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setPendingExport(null)}
                    className="rounded-md border border-border px-3 py-1.5 hover:bg-accent"
                  >
                    {t("common.cancel")}
                  </button>
                  {pendingExport.count > 0 && (
                    <button
                      type="button"
                      onClick={handleExportCodex}
                      className="rounded-md border border-border px-3 py-1.5 hover:bg-accent"
                    >
                      {t("settings.data.exportCodex")} {exportRatio}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </SettingSection>
      </CapabilityGate>

      {/* Data Management */}
      <SettingSection title={t("settings.data.management")}>
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <div>
              <span className="text-sm">
                {t("settings.data.rebuildMentionCache")}
              </span>
              {rescanRunning && (
                <p className="text-xs text-muted-foreground">
                  {t("settings.data.scanning")} {rescanProgress}/{rescanTotal}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={handleRebuildMentionCache}
              disabled={rescanRunning}
              className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-50"
            >
              {rescanRunning
                ? t("settings.data.running")
                : t("settings.data.rebuild")}
            </button>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-sm">{t("settings.data.ftsRebuild")}</span>
            <button
              type="button"
              onClick={handleRebuildFts}
              disabled={isRebuildingFts}
              className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-50"
            >
              {isRebuildingFts
                ? t("settings.data.running")
                : t("settings.data.rebuild")}
            </button>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-sm">{t("settings.data.vacuum")}</span>
            <button
              type="button"
              onClick={handleVacuum}
              disabled={isVacuuming}
              className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent disabled:opacity-50"
            >
              {isVacuuming ? t("settings.data.running") : "VACUUM"}
            </button>
          </div>
          <div
            className="flex items-center justify-between"
            data-blocking-confirm={confirmClear ? "data-delete" : undefined}
          >
            <div>
              <span className="text-sm">{t("settings.data.clearChat")}</span>
              <p className="text-xs text-muted-foreground">
                {t("settings.data.clearChatDesc")}
              </p>
            </div>
            <button
              type="button"
              data-testid="clear-chat-history-button"
              onClick={handleClearChatHistory}
              disabled={isClearingChat || lifecycleLocked}
              className={`rounded-md border px-3 py-1.5 text-sm disabled:opacity-50 ${
                confirmClear
                  ? "border-destructive bg-destructive/10 text-destructive"
                  : "border-border hover:bg-accent"
              }`}
            >
              {confirmClear
                ? t("settings.data.clearChatConfirm")
                : t("common.delete")}
              {AGENT_RUN_NOTIFY_ENABLED &&
                typeof confirmClear === "object" &&
                confirmClear.note && <> {confirmClear.note}</>}
            </button>
          </div>
          <div className="flex items-center justify-between pt-2">
            <div>
              <span className="text-sm text-destructive">
                {t("settings.data.deleteProject")}
              </span>
              <p className="text-xs text-muted-foreground">
                {t("settings.data.deleteProjectDesc")}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setConfirmDelete(!confirmDelete)}
              className="rounded-md border border-destructive px-3 py-1.5 text-sm text-destructive hover:bg-destructive/10"
            >
              {confirmDelete
                ? t("settings.data.deleteProjectNotImpl")
                : `${t("common.delete")}…`}
            </button>
          </div>
        </div>
      </SettingSection>

      <CapabilityGate capability="externalMount">
        <SettingSection title={t("externalMount.title")}>
          <SettingRow
            label={t("externalMount.manage")}
            description={t("externalMount.manageDesc")}
          >
            <button
              type="button"
              className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent"
              onClick={() => setMountDialogOpen(true)}
            >
              {t("externalMount.open")}
            </button>
          </SettingRow>
        </SettingSection>
      </CapabilityGate>

      {/* 意味検索インデックス（旧: AI タブ。FTS 再構築 / VACUUM と同族の索引保守）。 */}
      <SemanticIndexSection />

      {/* Integrity Check */}
      <SettingSection title={t("settings.data.integrityCheck")}>
        <IntegrityCheckSection />
      </SettingSection>

      {PROFILE_ACTIVATION_UI_ENABLED && (
        <Suspense fallback={null}>
          <ProfileActivationSettingsSection />
        </Suspense>
      )}

      <CapabilityGate capability="externalMount">
        <MountListDialog
          open={mountDialogOpen}
          onClose={() => setMountDialogOpen(false)}
        />
      </CapabilityGate>
    </div>
  );
}

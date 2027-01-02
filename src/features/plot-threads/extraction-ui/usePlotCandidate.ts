import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { runAuthoritativeMutation } from "@/features/concurrency/mutationAuthority";
import { narrativeExtractionAppendHumanDecision } from "@/application/narrative-extraction/nativeApi";
import { flushProjectNarrativeScope } from "@/application/narrative-extraction/projectSnapshotAdapter";
import { applyPlotCandidate } from "@/application/narrative-extraction/commitCoordinator";
import { listPlotThreads } from "../api";
import { usePlotThreadStore } from "../plotThreadStore";
import type { CandidateProps } from "./SavedPlotCard";

export function usePlotCandidate({
  session,
  proposal,
  runId,
  proposalSetId,
}: CandidateProps) {
  const { t } = useTranslation();
  const { projectId, current, authority } = session;
  const ref = {
    proposalId: proposal.proposalId,
    revisionId: proposal.currentRevisionId,
  };
  const [status, setStatus] = useState(proposal.status);
  const [commit, setCommit] =
    useState<Awaited<ReturnType<typeof applyPlotCandidate>>>();
  const [undone, setUndone] = useState(false);
  const [sameName, setSameName] = useState<boolean>();
  const [stale, setStale] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const applied = !!commit || !!proposal.application;

  async function perform(task: () => Promise<void>) {
    if (pending.current || !current()) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const outcome = await runAuthoritativeMutation(authority, task);
      if (outcome.status === "stale" && current()) setError(t("common.error"));
    } catch (cause) {
      if (!current()) return;
      setSameName(undefined);
      // 例外に含まれる本文や識別子は表示しない。
      const code = String(cause).match(/\b(?:NEX|NARRATIVE)_[A-Z_]+\b/)?.[0];
      if (
        code === "NEX_READ_SET_STALE" ||
        code === "NEX_SOURCE_BASIS_STALE" ||
        code === "NEX_SOURCE_MISSING"
      ) {
        setStale(true);
      } else setError(code ?? t("common.error"));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function checkScenes() {
    const sceneIds = [...new Set(proposal.quotes.map((q) => q.sceneId))];
    const result = await flushProjectNarrativeScope({
      projectId,
      authority,
      sceneIds,
    });
    if (result.status === "blocked" || !current())
      throw new Error("NEX_D4_REVIEW_INCOMPLETE");
  }

  function decide(decision: "approved" | "rejected") {
    if (applied) return;
    void perform(async () => {
      if (decision === "approved") await checkScenes();
      const result = await narrativeExtractionAppendHumanDecision({
        projectId,
        runId,
        ...ref,
        decision,
      });
      if (
        result.proposalId !== ref.proposalId ||
        result.revisionId !== ref.revisionId ||
        result.status !== decision
      )
        throw new Error("NEX_D4_REVIEW_INCOMPLETE");
      setStatus(result.status);
    });
  }

  function apply(name: string) {
    if (
      applied ||
      status !== "approved" ||
      stale ||
      proposal.freshness !== "fresh"
    )
      return;
    void perform(async () => {
      const threads = await listPlotThreads(projectId);
      if (!current()) return;
      const match = threads.some(
        (thread) => thread.projectId === projectId && thread.name === name,
      );
      // 確認の間に同名の筋が増えた場合も、知らせてからもう一度確認する。
      if (sameName === undefined || match !== sameName) {
        setSameName(match);
        return;
      }
      await checkScenes();
      const receipt = await applyPlotCandidate(
        { projectId, runId, proposalSetId },
        ref,
        current,
      );
      setCommit(receipt);
      setSameName(undefined);
      if (current()) await usePlotThreadStore.getState().load(projectId);
    });
  }

  function undo() {
    if (!commit || undone) return;
    void perform(async () => {
      await commit.undo();
      setUndone(true);
      if (current()) await usePlotThreadStore.getState().load(projectId);
    });
  }

  return {
    busy,
    undone,
    undo: commit && !undone ? undo : undefined,
    status,
    stale,
    error,
    applied,
    sameName,
    confirming: sameName !== undefined,
    decide,
    apply,
    cancel: () => setSameName(undefined),
  };
}

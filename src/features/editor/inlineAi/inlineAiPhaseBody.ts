import i18next from "i18next";
import { toast } from "sonner";
import {
  canReadNodeForAi,
  notifyHiddenNote,
} from "@/features/tree/noteAiVisibility";
import { isUnknownPhaseOverride } from "@/../electron/shared/readDomain/features/codex/context/codexAiVisibility";
import { useCodexStore } from "@/features/codex/codexStore";
import {
  isEntryExclusionPending,
  isEntryUnverified,
} from "@/features/codex/entryExclusion";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  isCodexContextModeHiddenFromAi,
  isNoteHiddenFromAi,
} from "@/features/codex/context/codexVisibilityPolicy";
import {
  findEffectiveOverridePhase,
  resolveApplicablePhases,
} from "@/features/codex/context/resolveApplicablePhases";
import { getCodexEntry } from "@/features/codex/api";
import { getPhase, type CodexEntryPhase } from "@/features/codex/phaseApi";
import {
  isPhaseExclusionPending,
  isPhaseUnverified,
} from "@/features/codex/phaseExclusion";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  addInlineAiBodySources,
  readInlineAiBodySources,
} from "./inlineAiBodySources";
import type { DocumentKey } from "../document/documentKey";

export const UNTRACKED_PEER_BODY_SOURCE = "untracked-peer-body";

// 同じ文書でも、読み込みごとに表示本文の出所を記録する。
const loadedBodySources = new WeakMap<DocumentKey, string | null>();

export function recordLoadedPhaseBodySource(
  key: DocumentKey,
  sourcePhaseId: string | null | undefined,
): void {
  if (sourcePhaseId !== undefined) {
    loadedBodySources.set(key, sourcePhaseId);
  }
}

export function adoptPeerBodySource(
  key: DocumentKey,
  senderVersion: { bodySourcePhaseId?: string | null } | undefined,
): void {
  if (key.kind !== "codex" || key.phaseId === null) return;
  recordLoadedPhaseBodySource(
    key,
    senderVersion === undefined
      ? UNTRACKED_PEER_BODY_SOURCE
      : senderVersion.bodySourcePhaseId,
  );
}

export function readLoadedPhaseBodySource(
  key: DocumentKey | null | undefined,
): string | null | undefined {
  return key ? loadedBodySources.get(key) : undefined;
}

/** 現在の基本設定と Phase 設定で本文を AI に送れることを確認する。 */
export function assertInlineAiPhaseBodyCanSend(
  documentKey: DocumentKey | null | undefined,
): void {
  if (documentKey?.kind !== "codex") return;
  const contextMode = useCodexStore
    .getState()
    .completionTargets.find(({ id }) => id === documentKey.id)?.contextMode;
  if (contextMode == null) {
    blockPhaseBody("inlineAi.entryVisibilityUnavailable");
  }
  if (isCodexContextModeHiddenFromAi(contextMode)) {
    blockPhaseBody("inlineAi.entryBodyHidden");
  }
  if (
    isEntryExclusionPending(documentKey.id) ||
    isEntryUnverified(documentKey.id)
  ) {
    blockPhaseBody("inlineAi.entryVisibilityUnavailable");
  }
  if (documentKey.phaseId === null) return;
  const phase = usePhaseStore
    .getState()
    .phasesByEntry[
      documentKey.id
    ]?.find(({ id }) => id === documentKey.phaseId);
  if (!phase || phaseBodyExcluded(phase)) {
    if (phase?.contextModeOverride === "hidden") {
      blockPhaseBody("inlineAi.phaseBodyHidden");
    }
    blockPhaseBody("inlineAi.phaseVisibilityUnavailable");
  }
  if (phase.contentOverride === null) {
    assertSourcesVisible(captureInlineAiBodySources(documentKey));
  }
}

export async function assertInlineAiPhaseReadable(
  documentKey: DocumentKey | null | undefined,
): Promise<void> {
  if (documentKey?.kind !== "codex" || documentKey.phaseId === null) return;
  const { phaseId } = documentKey;
  let phase;
  try {
    phase = await getPhase(phaseId);
  } catch {
    blockPhaseBody("inlineAi.phaseVisibilityUnavailable");
  }
  if (
    !phase ||
    phase.entryId !== documentKey.id ||
    isUnknownPhaseOverride(phase.contextModeOverride)
  ) {
    blockPhaseBody("inlineAi.phaseVisibilityUnavailable");
  }
  if (phase.contextModeOverride === "hidden") {
    blockPhaseBody("inlineAi.phaseBodyHidden");
  }
}

/**
 * 設定資料の本文を「チャットで調べる」へ渡す前に、保存済みの設定を読み直す。
 * 項目の行は段階の有無にかかわらず先に見る（送信時の門と同じ順）。本文を継ぐ段階は、
 * 送出時と同じ関数で継ぎ元を集め、継ぎ元の保存済みの行を読み直す。
 * 保存の最中か読み直しを確認できていない項目・段階・継ぎ元は、押した時と読み直した後の
 * どちらで見ても入れない（入力欄の文は利用者の操作で AI に届くため）。
 */
export async function assertInlineAiCodexBodyReadable(
  documentKey: DocumentKey | null | undefined,
): Promise<void> {
  if (documentKey?.kind !== "codex") return;
  // 継ぎ元は押した時点の表示で集める（送出時に bind する時と同じ関数）。
  const carrier: object = {};
  addInlineAiBodySources(carrier, captureInlineAiBodySources(documentKey));
  const atPress = settlingState(documentKey.id, documentKey.phaseId, carrier);
  await assertInlineAiEntryReadable(documentKey.id);
  await assertInlineAiPhaseReadable(documentKey);
  await assertInlineAiBodySourcesReadable(carrier);
  const afterRead = settlingState(documentKey.id, documentKey.phaseId, carrier);
  if (atPress.entry || afterRead.entry) {
    blockPhaseBody("inlineAi.entryVisibilityUnavailable");
  }
  if (atPress.phase || afterRead.phase) {
    blockPhaseBody("inlineAi.phaseVisibilityUnavailable");
  }
  if (atPress.sources || afterRead.sources) {
    blockPhaseBody("inlineAi.phaseBodyInheritedHidden");
  }
}

type SettlingState = { entry: boolean; phase: boolean; sources: boolean };

/** 保存中か、保存後の読み直しを確認できていないか。送信の門と同じ述語を id で引く。 */
function settlingState(
  entryId: string,
  phaseId: string | null,
  carrier: object,
): SettlingState {
  return {
    entry: isEntryExclusionPending(entryId) || isEntryUnverified(entryId),
    phase: phaseId !== null && isPhaseSettling(phaseId),
    sources: (readInlineAiBodySources(carrier) ?? []).some(({ phaseId: id }) =>
      isPhaseSettling(id),
    ),
  };
}

function isPhaseSettling(phaseId: string): boolean {
  return isPhaseExclusionPending(phaseId) || isPhaseUnverified(phaseId);
}

async function assertInlineAiEntryReadable(entryId: string): Promise<void> {
  let entry;
  try {
    entry = await getCodexEntry(getCurrentProjectId(), entryId);
  } catch {
    blockPhaseBody("inlineAi.entryVisibilityUnavailable");
  }
  const contextMode = entry?.contextMode;
  if (contextMode == null) {
    blockPhaseBody("inlineAi.entryVisibilityUnavailable");
  }
  // 不明な値は隠し扱い（resolveCodexContextExposure が閉じた側に倒す）。
  if (isCodexContextModeHiddenFromAi(contextMode)) {
    blockPhaseBody("inlineAi.entryBodyHidden");
  }
}

export function captureInlineAiBodySources(
  documentKey: DocumentKey | null | undefined,
) {
  if (documentKey?.kind !== "codex" || documentKey.phaseId === null) return [];
  const { phasesByEntry, sceneTimeIndex, resolutionMode } =
    usePhaseStore.getState();
  const phases = phasesByEntry[documentKey.id] ?? [];
  const phase = phases.find(({ id }) => id === documentKey.phaseId);
  if (phase?.contentOverride !== null) return [];

  const resolution = resolveApplicablePhases({
    phases,
    index: sceneTimeIndex,
    mode: resolutionMode,
    anchor: { kind: "phase", phaseId: phase.id },
  });
  const source = findEffectiveOverridePhase(resolution, "contentOverride");
  // 別画面で Phase が変わっても、読み込んだ本文が表示され続けることがある。
  const loaded = loadedBodySources.get(documentKey);
  const ids = source ? [source.id] : [];
  if (loaded != null && loaded !== source?.id) ids.push(loaded);
  return ids.map((phaseId) => ({ entryId: documentKey.id, phaseId }));
}

function phaseBodyExcluded(phase: CodexEntryPhase): boolean {
  return (
    isHiddenOrUnknownPhaseOverride(phase.contextModeOverride) ||
    isPhaseExclusionPending(phase.id) ||
    isPhaseUnverified(phase.id)
  );
}

function assertSourcesVisible(ids: ReturnType<typeof readInlineAiBodySources>) {
  for (const { entryId, phaseId } of ids ?? []) {
    const phase = usePhaseStore
      .getState()
      .phasesByEntry[entryId]?.find(({ id }) => id === phaseId);
    if (!phase || phaseBodyExcluded(phase)) {
      blockPhaseBody("inlineAi.phaseBodyInheritedHidden");
    }
  }
}

export function assertInlineAiBodySourcesCanSend(carrier: object) {
  assertSourcesVisible(readInlineAiBodySources(carrier));
}

export function isInlineAiBodySourceBlocked(carrier: object): boolean {
  try {
    assertInlineAiBodySourcesCanSend(carrier);
    return false;
  } catch (error) {
    if (error instanceof InlineAiPhaseBodyBlockedError) return true;
    throw error;
  }
}

export async function canReadInlineAiBodySources(
  carrier: object,
): Promise<boolean> {
  try {
    for (const { entryId, phaseId } of readInlineAiBodySources(carrier) ?? []) {
      const phase = await getPhase(phaseId);
      if (
        !phase ||
        phase.entryId !== entryId ||
        isHiddenOrUnknownPhaseOverride(phase.contextModeOverride)
      )
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function assertInlineAiBodySourcesReadable(carrier: object) {
  if (!(await canReadInlineAiBodySources(carrier))) {
    blockPhaseBody("inlineAi.phaseBodyInheritedHidden");
  }
}

function isHiddenOrUnknownPhaseOverride(mode: string | null): boolean {
  return mode === "hidden" || isUnknownPhaseOverride(mode);
}

export class InlineAiPhaseBodyBlockedError extends Error {
  constructor(reason = "Inline AI Phase body cannot be sent") {
    super(reason);
  }
}

export async function assertInlineAiNoteCanSend(id: string): Promise<void> {
  if (!(await canReadNodeForAi(id)))
    throw new InlineAiPhaseBodyBlockedError(notifyHiddenNote());
}

// 同じノートを複数の画面で変更しても、各保存が終わるまで除外する。
const pendingExclusions = new Set<{ id: string }>();

export function beginNoteExclusion(id: string) {
  const change = { id };
  pendingExclusions.add(change);
  return () => pendingExclusions.delete(change);
}

/** 保存値の確認とは別に、IPC の送出時点の画面の設定を同期的に確かめる。 */
export function blockHiddenNoteNow(id: string): boolean {
  const node = useTreeStore.getState().nodes.find((n) => n.id === id);
  const saving = [...pendingExclusions].some((change) => change.id === id);
  if (!saving && (!node || !isNoteHiddenFromAi(node))) return false;
  notifyHiddenNote();
  return true;
}

export function isInlineAiPhaseBodyBlocked(
  documentKey: DocumentKey | null | undefined,
): boolean {
  try {
    assertInlineAiPhaseBodyCanSend(documentKey);
    return false;
  } catch (error) {
    if (error instanceof InlineAiPhaseBodyBlockedError) return true;
    throw error;
  }
}

function blockPhaseBody(key: string): never {
  toast.info(i18next.t(key), { id: key });
  throw new InlineAiPhaseBodyBlockedError();
}

// A/B の各枠は先頭メッセージの参照を保つ。文書キーは監査や IPC の payload に含めない。
const promptDocuments = new WeakMap<object, DocumentKey | null>();

export function bindInlineAiPrompt<T extends object[]>(
  messages: T,
  documentKey: DocumentKey | null,
): T {
  if (readInlineAiBodySources(messages[0]) === undefined) {
    addInlineAiBodySources(
      messages[0],
      captureInlineAiBodySources(documentKey),
    );
  }
  promptDocuments.set(messages[0], documentKey);
  return messages;
}

export function assertInlineAiPromptCanSend(
  messages: readonly object[],
  requireBinding: boolean,
): void {
  const documentKey = inlineAiPromptDocument(messages);
  if (requireBinding && documentKey === undefined) {
    blockPhaseBody("inlineAi.phaseVisibilityUnavailable");
  }
  assertInlineAiPhaseBodyCanSend(documentKey);
  assertInlineAiBodySourcesCanSend(messages[0]);
}

export function inlineAiPromptDocument(messages: readonly object[]) {
  return promptDocuments.get(messages[0]);
}

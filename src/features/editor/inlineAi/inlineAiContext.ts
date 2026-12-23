import type { Editor } from "@tiptap/core";
import {
  addInlineAiBodySources,
  inheritInlineAiBodySources,
  readInlineAiCodexSources,
  setInlineAiCodexSources,
} from "./inlineAiBodySources";
import {
  assertInlineAiBodySourcesCanSend,
  captureInlineAiBodySources,
  assertInlineAiNoteCanSend,
  assertInlineAiPhaseBodyCanSend,
} from "./inlineAiPhaseBody";
import type { DocumentKey } from "../document/documentKey";
import type { InlineAiContext } from "./inlineAiTypes";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { visibleCodexForAi } from "@/features/codex/context/codexHiddenFromAi";
import { buildCodexSummaries } from "@/features/codex/context/codexSummaryLines";

/** カーソル前後の抽出文字数（バイト換算ではなく PM 位置単位） */
const CURSOR_BEFORE_CHARS = 500;
const CURSOR_AFTER_CHARS = 200;

export interface CodexEntryLike {
  id: string;
  name: string;
  summary: string | null;
}

export interface BuildInlineAiContextInput {
  editor: Editor;
  projectTitle: string;
  sceneTitle: string;
  /** 現在のシーンで検出されている Codex エントリ ID 一覧 */
  matchedCodexIds: string[];
  /** プロジェクト内の全 Codex エントリ */
  codexEntries: CodexEntryLike[];
  /** InlineAIPalette 等から渡されるユーザー引数 */
  arg?: string;
}

/**
 * 設計書1056-1073 の 5 層サブセットに沿った context を構築する。
 * - projectTitle / sceneTitle: 作品・シーン情報
 * - sceneText: 現在のシーン全文
 * - codexSummaries: 自動検出された Codex エントリの `name: summary`
 * - selectedText: 選択範囲（あれば）
 * - cursorContext: 選択なし時のみ、カーソル前後テキストに `【カーソル】` を挿入
 */
export function buildInlineAiContext(
  input: BuildInlineAiContextInput,
): InlineAiContext {
  const {
    editor,
    projectTitle,
    sceneTitle,
    matchedCodexIds,
    codexEntries,
    arg,
  } = input;

  const doc = editor.state.doc;
  const { from, to } = editor.state.selection;
  const sceneText = editor.getText();
  const hasSelection = from !== to;
  const selectedText = hasSelection ? doc.textBetween(from, to) : undefined;

  let cursorContext: string | undefined;
  if (!hasSelection) {
    const before = doc.textBetween(
      Math.max(0, from - CURSOR_BEFORE_CHARS),
      from,
      "\n",
      " ",
    );
    const after = doc.textBetween(
      to,
      Math.min(doc.content.size, to + CURSOR_AFTER_CHARS),
      "\n",
      " ",
    );
    cursorContext = `${before}【カーソル】${after}`;
  }

  const codexSummaries = buildCodexSummaries(
    matchedCodexIds,
    codexEntries,
    undefined,
    { lang: useSettingsStore.getState().projectLanguage },
  );

  return {
    projectTitle,
    sceneTitle,
    sceneText,
    codexSummaries,
    selectedText,
    cursorContext,
    arg,
    // ユーザー定義のインライン追記指示 (project_settings)。両呼び出し点を1箇所でカバー。
    customInstruction: useSettingsStore
      .getState()
      .get("aiPrompt.custom.inline", ""),
  };
}

type InlineAiSendScope = {
  projectId?: string | null;
  documentKey?: DocumentKey | null;
  /** 現在の場面。Codex・Snippet の編集中など場面でないときは null。 */
  sceneId?: string | null;
};

/**
 * AI へ送る context を作る。`buildInlineAiContext` との違いは、作者が hidden（AI に
 * 秘匿）と印した Codex を要約から除くこと。エディタ由来の項目（選択・カーソル・本文）は
 * await の前に同期で取り、DB を引く hidden 判定の間にカーソルが動いても変わらない。
 * 判定は chat の通常の文脈と同じ正本（`listCodexIdsHiddenFromAi`）で、現在の場面が
 * あればその場面の Phase で解決する。AI へ送る経路は必ずこちらを使う。
 */
export async function buildInlineAiContextForSend(
  input: BuildInlineAiContextInput & InlineAiSendScope,
): Promise<InlineAiContext> {
  const { documentKey } = input;
  assertInlineAiPhaseBodyCanSend(documentKey);
  const base = buildInlineAiContext({ ...input, matchedCodexIds: [] });
  addInlineAiBodySources(base, captureInlineAiBodySources(documentKey));
  const matchedCodexIds = [...input.matchedCodexIds];
  return withCodexSummaries(base, input.codexEntries, input, matchedCodexIds);
}

/** 再試行では最初の検出項目について、公開の判定と要約だけを読み直す。 */
export async function rebuildInlineAiContextForSend(
  first: InlineAiContext,
  codexEntries: CodexEntryLike[],
  documentKey: DocumentKey | null | undefined,
): Promise<InlineAiContext> {
  const sources = readInlineAiCodexSources(first);
  if (!sources?.matchedCodexIds)
    throw new Error("Missing inline AI Codex sources");
  const { projectId, sceneId, matchedCodexIds } = sources;
  const present = new Set(codexEntries.map(({ id }) => id));
  return withCodexSummaries(
    first,
    codexEntries,
    { projectId, sceneId, documentKey },
    matchedCodexIds,
    matchedCodexIds.filter((id) => present.has(id)),
  );
}

async function withCodexSummaries(
  base: InlineAiContext,
  codexEntries: CodexEntryLike[],
  { projectId, sceneId, documentKey }: InlineAiSendScope,
  matchedCodexIds: readonly string[],
  ids = matchedCodexIds,
): Promise<InlineAiContext> {
  // Phase で hidden を解除された Codex は、base ではなく Phase 解決後の要約を渡す。
  const visible = await visibleCodexForAi(ids, {
    projectId,
    sceneId,
  });
  const treeId =
    documentKey?.kind === "tree" ? documentKey.id : !documentKey && sceneId;
  if (treeId) await assertInlineAiNoteCanSend(treeId);
  assertInlineAiPhaseBodyCanSend(documentKey);
  assertInlineAiBodySourcesCanSend(base);
  const summaries = new Map<string, string>();
  const lang = useSettingsStore.getState().projectLanguage;
  const codexSummaries = buildCodexSummaries(
    visible.ids,
    codexEntries,
    visible.summaries,
    { unreadable: visible.unreadable, lang, included: summaries },
  );
  const released = new Set(
    [...summaries.keys()].filter((id) => visible.summaries.has(id)),
  );
  const context = { ...base, codexSummaries };
  inheritInlineAiBodySources(base, context);
  return setInlineAiCodexSources(context, {
    matchedCodexIds,
    summaries,
    released,
    lang,
    projectId,
    sceneId,
  });
}

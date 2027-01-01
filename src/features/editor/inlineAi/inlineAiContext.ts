import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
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
import { useCodexStore } from "@/features/codex/codexStore";
import {
  codexMentionIds,
  sceneTextWithCodexMentions,
} from "@/features/codex/context/codexMentionText";

/**
 * 送る文の選択・カーソル周辺で leaf の文字を決める。ルビは元の語だけ（読みは送らない）。
 * ほかの leaf は `other`（従来どおり）。位置の計算と照合には使わず、送る文だけに使う。
 */
function bodyLeafText(other: string) {
  return (node: ProseMirrorNode) =>
    node.type.name === "ruby" ? String(node.attrs.base ?? "") : other;
}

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
 * 本文と要約を除いた文脈を、呼び出し時点のエディタの状態（選択・カーソル）から作る。
 */
function inlineAiContextBase(input: BuildInlineAiContextInput) {
  const { editor, projectTitle, sceneTitle, arg } = input;

  const doc = editor.state.doc;
  const { from, to } = editor.state.selection;
  const hasSelection = from !== to;
  const selectedText = hasSelection
    ? doc.textBetween(from, to, undefined, bodyLeafText(""))
    : undefined;

  let cursorContext: string | undefined;
  if (!hasSelection) {
    const before = doc.textBetween(
      Math.max(0, from - CURSOR_BEFORE_CHARS),
      from,
      "\n",
      bodyLeafText(" "),
    );
    const after = doc.textBetween(
      to,
      Math.min(doc.content.size, to + CURSOR_AFTER_CHARS),
      "\n",
      bodyLeafText(" "),
    );
    cursorContext = `${before}【カーソル】${after}`;
  }

  return {
    projectTitle,
    sceneTitle,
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
  return {
    ...inlineAiContextBase(input),
    sceneText: input.editor.getText(),
    codexSummaries: buildCodexSummaries(
      input.matchedCodexIds,
      input.codexEntries,
      undefined,
      { lang: useSettingsStore.getState().projectLanguage },
    ),
  };
}

/**
 * AI へ送る context を作る。`buildInlineAiContext` との違いは、作者が hidden（AI に
 * 秘匿）と印した Codex を要約から除くこと。エディタ由来の項目（選択・カーソル・本文）は
 * await の前に同期で取り、DB を引く hidden 判定の間にカーソルが動いても変わらない。
 * 本文の Codex の言及は、同じ判定の結果で、見せてよい項目の今の名前だけを出す。
 * 判定は chat の通常の文脈と同じ正本（`listCodexIdsHiddenFromAi`）で、現在の場面が
 * あればその場面の Phase で解決する。AI へ送る経路は必ずこちらを使う。
 */
export async function buildInlineAiContextForSend(
  input: BuildInlineAiContextInput & InlineAiSendScope,
): Promise<InlineAiContext> {
  const { projectId, sceneId, documentKey, ...rest } = input;
  assertInlineAiPhaseBodyCanSend(documentKey);
  // 本文と mention は await 前に sync で取得する。PM doc は immutable。判定中に edit されても snapshot は変わらない。
  const doc = rest.editor.state.doc;
  const mentionIds = codexMentionIds(doc);
  // 言及の名前は全件の一覧から引く（絞り込みの結果の entries には無い項目も、見せてよければ名前を出す）。
  const nameTargets = useCodexStore.getState().completionTargets;
  const base: InlineAiContext = {
    ...inlineAiContextBase(rest),
    sceneText: "",
    codexSummaries: "",
  };
  addInlineAiBodySources(base, captureInlineAiBodySources(documentKey));
  return withCodexSummaries(
    base,
    rest.codexEntries,
    { projectId, sceneId, documentKey },
    [...rest.matchedCodexIds],
    { ids: mentionIds, render: { doc, nameTargets } },
  );
}

/** 再試行では最初の検出項目について、公開の判定と要約だけを読み直す。送る文の言及は最初のものを使い、その項目の公開の判定も読み直す。 */
export async function rebuildInlineAiContextForSend(
  first: InlineAiContext,
  codexEntries: CodexEntryLike[],
  documentKey: DocumentKey | null | undefined,
): Promise<InlineAiContext> {
  const sources = readInlineAiCodexSources(first);
  if (!sources?.matchedCodexIds)
    throw new Error("Missing inline AI Codex sources");
  const { projectId, sceneId, matchedCodexIds, mentionIds = [] } = sources;
  const present = new Set(codexEntries.map(({ id }) => id));
  return withCodexSummaries(
    first,
    codexEntries,
    { projectId, sceneId, documentKey },
    matchedCodexIds,
    { ids: mentionIds },
    matchedCodexIds.filter((id) => present.has(id)),
  );
}

/** 送る文に名前を出す言及。最初の送信は本文から作り、再試行は最初の送信の一覧を引き継ぐ。 */
type MentionForSend = {
  ids: readonly string[];
  /** 最初の送信だけ: 言及を名前に置き換える文書と、名前を引く全件の一覧。 */
  render?: {
    doc: ProseMirrorNode;
    nameTargets: ReadonlyArray<{ id: string; name: string }>;
  };
};

async function withCodexSummaries(
  base: InlineAiContext,
  codexEntries: CodexEntryLike[],
  { projectId, sceneId, documentKey }: InlineAiSendScope,
  matchedCodexIds: readonly string[],
  mention: MentionForSend,
  ids = matchedCodexIds,
): Promise<InlineAiContext> {
  // 検出済みの Codex と本文の言及を、1 回の判定にまとめて渡す。
  // Phase で hidden を解除された Codex は、base ではなく Phase 解決後の要約を渡す。
  const visible = await visibleCodexForAi(
    [...new Set([...ids, ...mention.ids])],
    { projectId, sceneId },
  );
  const treeId =
    documentKey?.kind === "tree" ? documentKey.id : !documentKey && sceneId;
  if (treeId) await assertInlineAiNoteCanSend(treeId);
  assertInlineAiPhaseBodyCanSend(documentKey);
  assertInlineAiBodySourcesCanSend(base);
  // 要約の対象は検出済みの Codex だけ。本文の言及だけの項目の要約は送らない。
  const matched = new Set(matchedCodexIds);
  const summaries = new Map<string, string>();
  const linesById = new Map<string, string>();
  const lang = useSettingsStore.getState().projectLanguage;
  const codexSummaries = buildCodexSummaries(
    visible.ids.filter((id) => matched.has(id)),
    codexEntries,
    visible.summaries,
    { unreadable: visible.unreadable, lang, included: summaries, linesById },
  );
  const released = new Set(
    [...summaries.keys()].filter((id) => visible.summaries.has(id)),
  );
  // 言及の名前は、見せてよい項目の今の名前だけ。名前を確かめられない項目は空文字にする。
  // 再試行では最初の本文（名前を含む）をそのまま使い、言及の一覧を引き継いで公開の判定を読み直す。
  let sceneText = base.sceneText;
  let sceneWithout = readInlineAiCodexSources(base)?.sceneWithout;
  let mentionIds = [...mention.ids];
  if (mention.render) {
    const visibleIds = new Set(visible.ids);
    const targetNames = new Map<string, string>(
      mention.render.nameTargets.map((target) => [target.id, target.name]),
    );
    const names = new Map<string, string>();
    for (const id of mention.ids) {
      const name = visibleIds.has(id) ? targetNames.get(id) : undefined;
      if (name) names.set(id, name);
    }
    const { doc } = mention.render;
    sceneText = sceneTextWithCodexMentions(doc, names);
    if (names.size)
      sceneWithout = (ids) =>
        sceneTextWithCodexMentions(
          doc,
          new Map([...names].filter(([id]) => !ids.has(id))),
        );
    mentionIds = [...names.keys()];
  }
  const context: InlineAiContext = { ...base, codexSummaries, sceneText };
  inheritInlineAiBodySources(base, context);
  return setInlineAiCodexSources(context, {
    matchedCodexIds,
    summaries,
    released,
    sceneWithout,
    without: (ids) => ({
      ...context,
      sceneText: sceneWithout?.(ids) ?? sceneText,
      codexSummaries: [...linesById]
        .filter(([id]) => !ids.has(id))
        .map(([, line]) => line)
        .join("\n"),
    }),
    // 送る文に名前を出した言及。送信の直前に、今も見せてよいままかを確かめる。
    mentionIds,
    lang,
    projectId,
    sceneId,
  });
}

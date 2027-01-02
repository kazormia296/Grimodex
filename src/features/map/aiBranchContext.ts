import type { Node } from "@xyflow/react";
import { summaryLineForAi } from "@/../electron/shared/summaryReadSafety";
import {
  generateAiBranchCards,
  type AiBranchSeed,
  type AiBranchProjectContext,
} from "./mapAiApi";
import type { AiBranchCard } from "./mapApi";
import { listNodes } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { useChatStore } from "@/features/chat/chatStore";
import {
  listPinnedCodexEntries,
  listPinnedSnippetEntries,
  listPinnedStickyEntries,
} from "@/features/chat/chatApi";
import { prosemirrorToSceneText, tiptapContentFromDb } from "@/lib/prosemirror";
// 断片の本文を読む口（登録は起動時。chat の文脈と同じ文字になる）。
import {
  readSnippetBodyForAi,
  readSnippetMentionIdsForAi,
} from "@/features/trash-bin/snippetBodyReader";
import { visibleMentionNames } from "@/features/codex/context/codexMentionAi";
import { fetchProjectContext } from "@/features/project/contextAtoms";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { isCodexContextModeHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";
import { listCodexIdsClosedForAiWithoutScene } from "@/features/codex/context/codexHiddenAnyPhase";
import type { AiOperationAuthority } from "@/features/ai-audit/projectScope";
import type { VsOptions } from "@/lib/verbalizedSampling";
import { debugLog, errorDetail } from "@/lib/debugLog";
import type { MapSticky, MapAiBranch } from "@/db/schema";

/** 1500 文字を超える seed body は prompt 圧迫を避けるため切り詰める。
 *  AI Branch は「種から派生」UX のため詳細より概要重視で十分。 */
const SEED_BODY_LIMIT = 1500;

function clampBody(s: string): string {
  const t = s.trim();
  if (t.length <= SEED_BODY_LIMIT) return t;
  return t.slice(0, SEED_BODY_LIMIT) + "\n…(以下省略)";
}

/**
 * 断片の本文の文字。JSON の doc だけ `prosemirrorToSceneText`（段落ごとの改行）で、
 * それ以外は送信前に判定するまで、言及先の名前を付けない。
 */
function snippetBodyForAi(raw: string | null | undefined) {
  const content = tiptapContentFromDb(raw);
  if (typeof content !== "string" && content.type === "doc") {
    return { body: clampBody(prosemirrorToSceneText(raw!)) || undefined };
  }
  return {
    body: clampBody(readSnippetBodyForAi(raw, new Map())) || undefined,
    snippetRaw: raw ?? undefined,
  };
}

/**
 * 種・Spotlight の由来を送信直前の判定まで運ぶ。公開の `AiBranchSeed` に id は含めない。
 */
export type AiBranchSeedSource = AiBranchSeed & {
  snippetRaw?: string;
  codexEntryId?: string;
  treeNodeId?: string;
};

/**
 * React Flow ノード id 群を受け取り、各ノードを seed として利用するための
 * title + body 抽出を行う。本文は store / 引数のローカル state から拾うので
 * 追加の IPC は走らない (project fetch 以外は同期)。
 */
export function collectAiBranchSeeds(
  nodes: Node[],
  stickies: MapSticky[],
  aiBranches: MapAiBranch[],
): AiBranchSeedSource[] {
  const treeNodes = useTreeStore.getState().nodes;
  const codexEntries = useCodexStore.getState().entries;
  const snippets = useSnippetStore.getState().entries;

  const seeds: AiBranchSeedSource[] = [];

  for (const n of nodes) {
    if (n.id.startsWith("scene:") || n.id.startsWith("note:")) {
      const id = n.id.slice(n.id.indexOf(":") + 1);
      const tree = treeNodes.find((t) => t.id === id);
      if (
        !tree ||
        isCodexContextModeHiddenFromAi(tree.contextMode ?? "mentioned")
      )
        continue;
      seeds.push({
        type: n.id.startsWith("scene:") ? "scene" : "note",
        treeNodeId: tree.id,
        title: tree.title || "(無題)",
        body: tree.synopsis ? clampBody(tree.synopsis) : undefined,
      });
    } else if (n.id.startsWith("codex:")) {
      const id = n.id.slice("codex:".length);
      const entry = codexEntries.find((e) => e.id === id);
      if (!entry) continue;
      // 作者が AI に秘匿（hidden）と印した Codex は種にしない。chat の
      // nonSceneContextSource と同じ正本（codexVisibilityPolicy）で、地図は
      // 場面を持たないので base の mode で判定する。
      if (isCodexContextModeHiddenFromAi(entry.contextMode)) continue;
      // summary を主、空なら content の本文を fallback。
      const rawBody =
        summaryLineForAi(entry, useSettingsStore.getState().projectLanguage) ||
        (entry.content ? prosemirrorToSceneText(entry.content).trim() : "");
      seeds.push({
        type: "codex",
        title: entry.name || "(無題)",
        body: rawBody ? clampBody(rawBody) : undefined,
        codexEntryId: entry.id,
      });
    } else if (n.id.startsWith("sticky:")) {
      const id = n.id.slice("sticky:".length);
      const sticky = stickies.find((s) => s.id === id);
      if (!sticky) continue;
      const body = sticky.body
        ? prosemirrorToSceneText(sticky.body).trim()
        : "";
      seeds.push({
        type: "sticky",
        title: sticky.title || sticky.previewText || "(Sticky)",
        body: body ? clampBody(body) : undefined,
      });
    } else if (n.id.startsWith("snippet:")) {
      const id = n.id.slice("snippet:".length);
      const snippet = snippets.find((s) => s.id === id);
      if (!snippet) continue;
      seeds.push({
        type: "snippet",
        title: snippet.title || "(スニペット)",
        ...snippetBodyForAi(snippet.content),
      });
    } else if (n.id.startsWith("ai_branch:")) {
      const id = n.id.slice("ai_branch:".length);
      const branch = aiBranches.find((b) => b.id === id);
      if (!branch) continue;
      seeds.push({
        type: "ai_branch",
        title: branch.prompt.slice(0, 60),
        body: branch.prompt.length > 60 ? branch.prompt : undefined,
      });
    }
  }

  return seeds;
}

/**
 * Project info を AI Branch 用に整形して返す。共有 atom
 * fetchProjectContext (features/project/contextAtoms) の薄ラッパ。
 * field 名が outline→synopsis に変わるだけ。
 */
export async function fetchAiBranchProjectContext(
  projectId: string,
): Promise<AiBranchProjectContext | null> {
  const ctx = await fetchProjectContext(projectId);
  if (!ctx) return null;
  return {
    title: ctx.title,
    genre: ctx.genre,
    pov: ctx.pov,
    tense: ctx.tense,
    synopsis: ctx.outline,
    styleGuide: ctx.styleGuide,
    aiInstructions: ctx.aiInstructions,
    // en プロジェクトは AI Branch プロンプトを英語で組む。
    language: ctx.language,
    // ユーザー定義の AI Branch 追記指示 (project_settings)。空なら system に出ない。
    customInstruction: useSettingsStore
      .getState()
      .get("aiPrompt.custom.aiBranch", ""),
  };
}

/**
 * アクティブな Chat session の pin (Codex / Snippet / Sticky) を AI
 * Branch の seed 配列の前段に挿入する。Chat で「常時参照したい世界観」
 * として pin したエンティティを Map AI Branch 側でも自動で踏まえる
 * ためのブリッジ。session が無いときは空配列。
 *
 * 設計上の妥協:
 *  - chat session は project-scoped かつ複数存在しうるが、ここでは
 *    activeSessionId 一本だけを参照する。「ユーザーが今フォーカス
 *    している世界観」を流用するセマンティクス。
 *  - pin の本文は plain 化（断片は snippetBodyForAi）、長文は 1500 字 clamp。
 *  - 失敗は silent (空配列フォールバック)。
 */
export async function fetchActiveSessionSpotlight(): Promise<
  AiBranchSeedSource[]
> {
  const sessionId = useChatStore.getState().activeSessionId;
  if (!sessionId) return [];

  try {
    const [codexPins, snippetPins, stickyPins] = await Promise.all([
      listPinnedCodexEntries(sessionId),
      listPinnedSnippetEntries(sessionId),
      listPinnedStickyEntries(sessionId),
    ]);

    const out: AiBranchSeedSource[] = [];

    for (const entry of codexPins) {
      // hidden の pin は AI に渡さない（seed と同じ判定）。
      if (isCodexContextModeHiddenFromAi(entry.contextMode)) continue;
      const rawBody =
        summaryLineForAi(entry, useSettingsStore.getState().projectLanguage) ||
        (entry.content ? prosemirrorToSceneText(entry.content).trim() : "");
      out.push({
        type: "codex",
        title: entry.name || "(無題)",
        body: rawBody ? clampBody(rawBody) : undefined,
        codexEntryId: entry.id,
      });
    }

    for (const sn of snippetPins) {
      out.push({
        type: "snippet",
        title: sn.title || "(スニペット)",
        ...snippetBodyForAi(sn.content),
      });
    }

    for (const st of stickyPins) {
      const body = st.content ? prosemirrorToSceneText(st.content).trim() : "";
      out.push({
        type: "sticky",
        title: st.title || "(Sticky)",
        body: body ? clampBody(body) : undefined,
      });
    }

    return out;
  } catch {
    return [];
  }
}

/** hidden（AI に秘匿）の判定に失敗したため、何も送らなかった。画面には原因の文を出さない（debugLog のみ）。 */
export const MAP_AI_BRANCH_HIDDEN_CHECK_FAILED =
  "MAP_AI_BRANCH_HIDDEN_CHECK_FAILED" as const;

export class AiBranchHiddenCheckFailedError extends Error {
  readonly code = MAP_AI_BRANCH_HIDDEN_CHECK_FAILED;

  constructor() {
    super("AI Branch hidden check failed; nothing was sent");
    this.name = "AiBranchHiddenCheckFailedError";
  }
}

/** 由来の id を剥がして、公開の `AiBranchSeed` に戻す。 */
function stripSource(
  seed: AiBranchSeedSource,
  names: ReadonlyMap<string, string>,
): AiBranchSeed {
  const { codexEntryId: _codex, treeNodeId: _tree, snippetRaw, ...rest } = seed;
  if (snippetRaw !== undefined) {
    rest.body = clampBody(readSnippetBodyForAi(snippetRaw, names)) || undefined;
  }
  return rest;
}

/**
 * 「AI に送られない Codex」の判定の部品。送信の直前の判定（`prepareAiBranchSendContext`）と、
 * 確認ダイアログの注記（`listAiBranchCodexIdsNotSent`）が同じここを通る（規則を 2 か所に書かない）。
 * 規則の正本は `listCodexIdsClosedForAiWithoutScene`（base が hidden・不明、Phase に不明な override がある、
 * DB に無い・この project でない）。id が 1 件も無ければ DB を読まない。DB の読みの失敗は reject する。
 */
async function findHiddenCodexIds(
  projectId: string,
  entryIds: ReadonlySet<string>,
): Promise<Set<string>> {
  if (entryIds.size === 0) return new Set<string>();
  return listCodexIdsClosedForAiWithoutScene({
    entryIds: [...entryIds],
    projectId,
  });
}

/**
 * 確認ダイアログの種の一覧（chip）に「AI には送られません」の注記を出す対象を、DB で求める
 * （DR-MP4-43、ユーザー決定 2026-11-23）。送信の直前の判定と同じ部品（`findHiddenCodexIds`）を通る。
 * これは表示の補助で、送信を許可・拒否するのは `runAiBranchGeneration` の判定だけ。
 * 失敗したら reject する（呼び側は注記なしにするだけで、ダイアログを開けなくしない）。
 */
export async function listAiBranchCodexIdsNotSent(input: {
  projectId: string;
  entryIds: readonly string[];
}): Promise<Set<string>> {
  const projectId = input.projectId?.trim();
  if (!projectId) throw new AiBranchHiddenCheckFailedError();
  return findHiddenCodexIds(projectId, new Set(input.entryIds));
}

/** 注記と送信の各時点で、保存側で許される場面・ノートを読み直す。 */
async function listOpenTreeIds(projectId: string): Promise<Set<string>> {
  const open = new Set<string>();
  for (const node of await listNodes(projectId)) {
    if (
      node.projectId === projectId &&
      !isCodexContextModeHiddenFromAi(node.contextMode ?? "mentioned")
    ) {
      open.add(node.id);
    }
  }
  return open;
}

export async function listAiBranchTreeIdsNotSent(input: {
  projectId: string;
  nodeIds: readonly string[];
}): Promise<Set<string>> {
  const projectId = input.projectId?.trim();
  if (!projectId) throw new AiBranchHiddenCheckFailedError();
  if (!input.nodeIds.length) return new Set();
  const open = await listOpenTreeIds(projectId);
  return new Set(input.nodeIds.filter((id) => !open.has(id)));
}

/**
 * `notSentLocally` は収集時に種から外した項目・場面・ノートを示す。
 * 由来の id は DB での注記の判定に使う。
 */
export interface AiBranchSeedChipMeta {
  codexEntryId?: string;
  treeNodeId?: string;
  notSentLocally?: boolean;
}

/** React Flow のノード id と収集済みの種から chip の注記を決める。 */
export function buildAiBranchSeedChipMeta(
  nodeId: string,
  seeds: readonly AiBranchSeedSource[],
): AiBranchSeedChipMeta | undefined {
  if (nodeId.startsWith("scene:") || nodeId.startsWith("note:")) {
    const collected = seeds.find(
      (s) => s.treeNodeId && `${s.type}:${s.treeNodeId}` === nodeId,
    );
    return collected
      ? { treeNodeId: collected.treeNodeId, notSentLocally: false }
      : { notSentLocally: true };
  }
  if (!nodeId.startsWith("codex:")) return undefined;
  const codexEntryId = nodeId.slice("codex:".length);
  const collected = seeds.some(
    (s) => s.type === "codex" && s.codexEntryId === codexEntryId,
  );
  return { codexEntryId, notSentLocally: !collected };
}

/**
 * 送信の直前に、種・Spotlight の Codex と場面・ノートを DB で判定して hidden を除く。
 *
 * 地図は場面を持たないので、base が hidden・不明、Phase に不明な override がある、
 * DB に無い・この project でない Codex は送らない（`listCodexIdsClosedForAiWithoutScene`。DR-MP4-43）。
 * 判定に失敗したら `AiBranchHiddenCheckFailedError` で reject し、何も送らない（fail-closed）。
 * 判定対象のある種類だけ DB を読み、種の順序を保つ。
 */
export async function prepareAiBranchSendContext(input: {
  projectId: string;
  seeds: readonly AiBranchSeedSource[];
}): Promise<{
  projectCtx: AiBranchProjectContext | null;
  seeds: AiBranchSeed[];
  spotlight: AiBranchSeed[];
}> {
  // helper は projectId が空だと project で絞らない。入口で守る。
  const projectId = input.projectId?.trim();
  if (!projectId) {
    debugLog.warn("codex-hidden", "AI Branch に projectId が無いので送らない");
    throw new AiBranchHiddenCheckFailedError();
  }

  const [projectCtx, pins] = await Promise.all([
    fetchAiBranchProjectContext(projectId),
    fetchActiveSessionSpotlight(),
  ]);

  const isCodex = (s: AiBranchSeedSource) => s.type === "codex";
  const entryIds = new Set<string>();
  const mentionIds = new Set<string>();
  for (const s of [...input.seeds, ...pins]) {
    if (isCodex(s) && s.codexEntryId) entryIds.add(s.codexEntryId);
    if (s.snippetRaw) {
      for (const id of readSnippetMentionIdsForAi(s.snippetRaw))
        mentionIds.add(id);
    }
  }
  for (const id of mentionIds) entryIds.add(id);

  let openTreeIds: Set<string>;
  let hidden: Set<string>;
  try {
    hidden = await findHiddenCodexIds(projectId, entryIds);
    openTreeIds = input.seeds.some((s) => s.treeNodeId)
      ? await listOpenTreeIds(projectId)
      : new Set();
  } catch (error) {
    debugLog.warn(
      "codex-hidden",
      "hidden 判定に失敗したので AI Branch を送らない",
      errorDetail(error),
    );
    throw new AiBranchHiddenCheckFailedError();
  }

  // 判定に必要な id がない種は送らない。
  const sendable = (s: AiBranchSeedSource): boolean => {
    if (s.type === "scene" || s.type === "note") {
      return !!s.treeNodeId && openTreeIds.has(s.treeNodeId);
    }
    if (!isCodex(s)) return true;
    return !!s.codexEntryId && !hidden.has(s.codexEntryId);
  };

  const names = await visibleMentionNames(
    [...mentionIds],
    useCodexStore.getState().entries,
    projectId,
    [null],
  );
  for (const id of hidden) names.delete(id);
  const prepare = (seed: AiBranchSeedSource) => stripSource(seed, names);
  return {
    projectCtx,
    seeds: input.seeds.filter(sendable).map(prepare),
    spotlight: pins.filter(sendable).map(prepare),
  };
}

/**
 * AI Branch の生成（判定から送信まで）。`generateAiBranchCards` の呼び元はここだけで、
 * hidden の判定を必ず先に通す（呼び元が判定を飛ばして送る経路を作らない）。
 *
 * 順序：project 文脈・pin の取得 → hidden の判定 → `assertAuthority()` → 送信。
 * 判定に失敗したら送信 0 回で reject する。`assertAuthority` が throw しても送信 0 回。
 */
export async function runAiBranchGeneration(input: {
  prompt: string;
  count: number;
  seeds: readonly AiBranchSeedSource[];
  vs: VsOptions | null;
  authority: AiOperationAuthority;
  /** 非同期の読みの後・送信の直前に呼ぶ。project・board の切替を検出したら throw する。 */
  assertAuthority: () => void;
}): Promise<AiBranchCard[]> {
  const { projectCtx, seeds, spotlight } = await prepareAiBranchSendContext({
    projectId: input.authority.projectId,
    seeds: input.seeds,
  });
  // 文脈・判定は非同期で、切替の間に古い store を見たかもしれない。送信の前に必ず確かめる。
  input.assertAuthority();
  return generateAiBranchCards(
    input.prompt,
    input.count,
    seeds,
    projectCtx,
    spotlight,
    input.vs,
    input.authority,
  );
}

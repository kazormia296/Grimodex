import { getSchema } from "@tiptap/core";
import { Node as ProseMirrorNode, type Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { loadAuthorshipSpans } from "@/features/attribution/api";
import { prepareAuthorshipFallback } from "@/features/editor/anchorLoads";
import { addMissingForeshadowMarks } from "@/features/editor/document/sceneSidecars";
import { getEditorExtensions } from "@/features/editor/extensions";
import { loadForeshadowAnchors } from "@/features/foreshadow/saveAnchors";
import { loadSceneFull } from "@/features/tree/api";
import { saveScene } from "@/features/editor/editorSaveRegistry";
import { persistSceneBody } from "@/features/editor/persistSceneBody";
import {
  handOffSceneVersion,
  readOpenSceneBodies,
} from "@/features/editor/sceneVersionHandoff";
import { agentAcceptProseStage } from "@/features/agent-writes/prose";
import { useTreeStore } from "@/features/tree/treeStore";
import { encodeDocumentKey } from "@/features/editor/document/documentKey";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { isFileBackedNode } from "@/features/external-mount/externalRootStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  codexMentionIds,
  codexMentionText,
  isCodexMentionAttrs,
} from "@/features/codex/context/codexMentionText";
import type { PendingProseProposal } from "@/features/agent-writes/proseStagingStore";
import { isElectron } from "@/lib/shell";
import { IpcInvokeError } from "@/lib/tauri";

export type AutoApplySkipReason =
  | "unsupported-mode"
  | "empty-text"
  | "scene-missing"
  | "file-backed"
  | "content-unparseable"
  | "anchor-not-found"
  | "anchor-ambiguous"
  | "inline-ai-pending"
  | "stale-base-version"
  | "already-finalized"
  | "deferred"
  | "authority-changed";

export interface AutoApplyOutcome {
  applied: boolean;
  reason?: AutoApplySkipReason;
}

export type AnchorResolve =
  | { pos: number }
  | { error: "anchor-not-found" | "anchor-ambiguous" };

/**
 * Resolve a content anchor to a top-level block boundary for headless insertion.
 * Finds the single top-level block whose text contains `anchorText` and returns
 * the position before/after it. Zero or multiple matches → an error (the caller
 * must NOT guess; it leaves the proposal for manual review). Block boundaries
 * are valid insertion points for the block paragraphs the applier builds.
 * `blockText` only decides which block matches; the position always comes from
 * the document itself.
 */
export function resolveAnchorInsertPos(
  doc: ProseMirrorNode,
  anchorText: string,
  position: "before" | "after",
  blockText: (block: ProseMirrorNode) => string = (block) => block.textContent,
): AnchorResolve {
  const needle = anchorText.trim();
  if (!needle) return { error: "anchor-not-found" };
  let count = 0;
  let offset = 0;
  let size = 0;
  doc.forEach((node, nodeOffset) => {
    if (blockText(node).includes(needle)) {
      count += 1;
      offset = nodeOffset;
      size = node.nodeSize;
    }
  });
  if (count === 0) return { error: "anchor-not-found" };
  if (count > 1) return { error: "anchor-ambiguous" };
  return { pos: position === "before" ? offset : offset + size };
}

/** 段落の文を、Codex の言及を「@今の名前」にして読む。`names` に無い項目は空。 */
function blockTextWithMentionNames(
  names: ReadonlyMap<string, string>,
): (block: ProseMirrorNode) => string {
  return (block) =>
    block.textBetween(0, block.content.size, "", (leaf) =>
      leaf.type.name === "mention"
        ? codexMentionText(String(leaf.attrs.id ?? ""), names)
        : (leaf.type.spec.leafText?.(leaf) ?? ""),
    );
}

/** Codex 以外（場面・ノート）の言及があるか。今の題を引かないので、名前入りの文を作れない。 */
function hasOtherMention(doc: ProseMirrorNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (node.type.name === "mention" && !isCodexMentionAttrs(node.attrs))
      found = true;
    return !found;
  });
  return found;
}

/**
 * 外部の AI が読んだ本文と同じ条件の、項目の今の名前。外部の AI は場面ごとの Phase を通さずに
 * 読むので、この場面の Phase でだけ見せる項目（`released`）は空のままにする。
 * 読めない時は null。
 */
async function currentMentionNames(
  ids: readonly string[],
  projectId: string,
  sceneId: string,
): Promise<ReadonlyMap<string, string> | null> {
  try {
    const [{ readCodexNames }, { resolveCodexForAi }, { db }] =
      await Promise.all([
        import("@/../electron/shared/readDomain/core/chronicleReaders"),
        import("@/features/codex/context/codexHiddenFromAi"),
        import("@/db/client"),
      ]);
    const { names } = await readCodexNames(db, projectId);
    const { texts } = await resolveCodexForAi({
      entryIds: ids,
      projectId,
      sceneId,
    });
    const visible = new Map<string, string>();
    for (const [id, text] of texts) {
      const name = names.get(id);
      if (name && !text.released) visible.set(id, name);
    }
    return visible;
  } catch {
    return null;
  }
}

/**
 * 錨が当たりうる段落の数。今の本文で当たる段落と、言及を今の名前にした文で当たる段落
 * （「@」の有無は問わない）を合わせて数える。入る場所を決めるのには使わない。
 */
function countPossibleAnchorBlocks(
  doc: ProseMirrorNode,
  anchorText: string,
  names: ReadonlyMap<string, string>,
): number {
  const blockText = blockTextWithMentionNames(names);
  const needle = anchorText.trim();
  const looseNeedle = needle.replaceAll("@", "");
  let count = 0;
  doc.forEach((block) => {
    if (
      block.textContent.includes(needle) ||
      blockText(block).replaceAll("@", "").includes(looseNeedle)
    ) {
      count += 1;
    }
  });
  return count;
}

let cachedSchema: Schema | null = null;
function getDocSchema(): Schema {
  if (!cachedSchema) {
    // The mention stub is load-bearing: without it the schema omits the mention
    // node and `Node.fromJSON` throws on any doc containing an @mention.
    cachedSchema = getSchema(
      getEditorExtensions({ setMentionPopup: () => {} }),
    );
  }
  return cachedSchema;
}

/**
 * Build the scene doc to append to.
 *
 * Returns null when the stored content is non-empty but unparseable. The caller
 * MUST abort then: this is an UNATTENDED writer, so building a fresh empty doc
 * and persisting would silently DESTROY the existing (just unreadable-here)
 * prose with no undo and no retry. Only genuinely empty content yields a fresh
 * empty doc to append into.
 */
function buildDoc(schema: Schema, raw: string): ProseMirrorNode | null {
  const t = raw.trim();
  const isEmpty = t === "" || t === "{}" || t === "[]";
  if (!isEmpty) {
    // non-JSON, or JSON the schema rejects → do NOT clobber; bail to the caller
    if (!t.startsWith("{")) return null;
    try {
      return ProseMirrorNode.fromJSON(schema, JSON.parse(t));
    } catch {
      return null;
    }
  }
  const empty = schema.topNodeType.createAndFill();
  if (!empty) throw new Error("failed to build empty ProseMirror doc");
  return empty;
}

/** 版の食い違いで拒まれた時を含めて、本文を書く回数の上限。 */
const WRITE_ATTEMPTS = 3;

/** Core が適用を拒んだ応答だけで、確定済みの判定や当て直しを行う。 */
const isRejectedProseApply = (error: unknown): error is IpcInvokeError =>
  error instanceof IpcInvokeError &&
  error.command === "agent_apply_prose_stage" &&
  error.outcome === "failed" &&
  error.cause === undefined;

/**
 * Apply a *proposed* prose-staging row to the scene body off-screen (no mounted
 * editor) and finalize the staging row. This is the headless analogue of the
 * human-accept path: it mirrors that path's exact primitives — `tr.insertText`
 * at end-of-doc plus an `authorship` (`source='ai'`) mark over the inserted
 * `[pos, pos+text.length)` span — on a schema-only ProseMirror `EditorState`
 * (no DOM view), then funnels persistence through {@link persistSceneBody} so
 * the full side-effect cascade (authorship_spans, mentions, semantic re-index,
 * …) fires identically to a live save.
 *
 * Supports `append` (end of scene) and anchored `insert` (mid-scene, positioned
 * by `anchorText` content). Plain `insert` (live caret) and `replace` (live doc
 * range) can't be reconstructed headlessly, so those rows are left `proposed`
 * for a human to review in the diff UI.
 *
 * Ordering note: in Electron the body write and the `accepted` flip are one
 * transaction, so a row is `accepted` only when its body was written; any
 * refusal or failure leaves it `proposed` for the manual diff review, and a row
 * someone else finalized refuses the write (no double insert). The browser
 * fallback has no such transaction and keeps finalizing BEFORE the write: a
 * write-first order there would re-apply a still-`proposed` row.
 */
export async function autoApplyProseProposal(
  proposal: PendingProseProposal,
  isAuthoritative: () => boolean = () => true,
): Promise<AutoApplyOutcome> {
  const { stagingId, sceneId, text, mode, anchorText } = proposal;

  // Headless-appliable: append (end of scene) or anchored insert (mid-scene by
  // content). Plain insert (live cursor) and replace (live range) are not.
  const anchored = mode === "insert" && !!anchorText;
  if (mode !== "append" && !anchored) {
    return { applied: false, reason: "unsupported-mode" };
  }
  if (!text.trim()) return { applied: false, reason: "empty-text" };

  const node = useTreeStore.getState().nodes.find((n) => n.id === sceneId);
  if (!node) return { applied: false, reason: "scene-missing" };
  if (isFileBackedNode(node.sourceUri)) {
    return { applied: false, reason: "file-backed" };
  }
  const documentKey = {
    kind: "tree" as const,
    id: sceneId,
    storage: "database" as const,
  };

  const schema = getDocSchema();
  // Flush any pending debounced autosave BEFORE reading the DB: if the scene is
  // open with unsaved live edits, appending to the stale DB body could discard
  // the user's latest typing. saveScene is a no-op
  // when no editor is mounted (the scene cannot be dirty then).
  // 本文・未配置ビート・版は 1 回の読みで取る。未配置ビートは読んだ値をそのまま
  // 書き戻す（画面の置き場は、読み込んでいない場面では空）。権限が失効したら null。
  const readScene = async () => {
    await saveScene(sceneId);
    return isAuthoritative() ? loadSceneFull(sceneId) : null;
  };
  if (!isAuthoritative()) {
    return { applied: false, reason: "authority-changed" };
  }
  let read = await readScene();
  if (!read) return { applied: false, reason: "authority-changed" };

  // Stale 検知: propose 時点の tree_nodes.version (prose_staging.base_version)
  // と現在の version を突き合わせる。saveSceneContent が本文書き込みごとに
  // version を bump する (tree/api.ts) ので、propose 後に human / AI / 復元系の
  // 保存が挟まっていれば不一致になる。不一致なら適用せず `proposed` のまま残し、
  // 既存の scene 用 conflict 導線 (externalWriteStore → ExternalEditConflictBanner)
  // に流す。not-applied の手動 diff レビューへの fallback は両経路が担う:
  // live poller (externalWriteFeed) と backlog drain (autoAcceptFeed) が
  // proseStagingStore.enqueue し、シーンを開いた時の再ロード
  // (useAgentProseStaging) も stale 行は suppress せず enqueue する。
  //
  // 意図した安全側の挙動 (無人 writer は疑わしければ書かない):
  //  - 直前の saveScene() flush は dirty ゲート付き (editorSaveRegistry の
  //    dirtyGatedSaveHandler) で、未保存編集があるときだけ保存 + bump する。
  //    dirty な open シーンはここでブロックされ手動レビューに落ち、clean な
  //    open シーンは no-op flush → version 不変 → 自動適用と版の引継ぎが走る。externalWriteFeed の既存
  //    ポリシー「dirty なら conflict / clean なら自動反映」と同じ。
  //  - AI 適用自身も saveSceneContent 経由で bump するので、1 件目の適用前に
  //    propose された 2 件目は base が古くなりブロックされる。
  //  - この比較は確定の前の 1 回だけ。比較の後に入った書込みで本文の書込みが
  //    拒まれた時は、読み直した本文に当て直す。
  // baseVersion の無い proposal (in-app 直接 enqueue = diff UI 専用) は比較
  // 不能なので従来動作を維持する。
  if (proposal.baseVersion !== undefined) {
    if (!isAuthoritative()) {
      return { applied: false, reason: "authority-changed" };
    }
    if (read.version !== proposal.baseVersion) {
      console.warn(
        `[autoApplyProse] stale base_version for scene ${sceneId}: ` +
          `proposed at v${proposal.baseVersion}, scene is now v${read.version}; ` +
          "leaving proposal for manual review",
      );
      useExternalWriteStore.getState().pushConflict({
        documentKey,
        sceneId,
        domain: "prose",
        opType: "prose.stale",
        entityId: stagingId,
      });
      return { applied: false, reason: "stale-base-version" };
    }
  }

  // 錨の位置を決める。まず今の本文で探し、見つからない時だけ、言及を今の名前にした文で探す。
  // 今の本文で 1 か所に決まっても、AI が読んだ文では別の段落にも当たりうる時は止める。
  const resolveAnchor = async (
    doc: ProseMirrorNode,
    anchor: string,
    projectId: string,
  ): Promise<AnchorResolve> => {
    const position = proposal.anchorPosition ?? "after";
    const first = resolveAnchorInsertPos(doc, anchor, position);
    if ("error" in first && first.error === "anchor-ambiguous") return first;
    // 場面の言及の題は引かないので、AI が読んだ文での当たりを数えられない。
    if (hasOtherMention(doc)) {
      return "error" in first ? first : { error: "anchor-ambiguous" };
    }
    const mentionIds = codexMentionIds(doc);
    if (mentionIds.length === 0) return first;
    const names = await currentMentionNames(mentionIds, projectId, sceneId);
    if (!("error" in first)) {
      // 名前を読めない時は数え直せないので、無人では書かない。
      return names && countPossibleAnchorBlocks(doc, anchor, names) <= 1
        ? first
        : { error: "anchor-ambiguous" };
    }
    if (!names) return first;
    return resolveAnchorInsertPos(
      doc,
      anchor,
      position,
      blockTextWithMentionNames(names),
    );
  };

  // 読んだ本文に提案を足した次の本文を作る。当て直しでは読み直した本文に作り直す。
  const plan = async ({
    content,
    projectId,
  }: {
    content: string;
    projectId: string;
  }) => {
    const doc = buildDoc(schema, content);
    // Fail safe: never replace unreadable-but-present prose with an empty doc.
    if (!doc) return { reason: "content-unparseable" } as const;

    // Resolve the insertion position: end-of-doc for append, or the anchored
    // block boundary for a content-anchored insert (fail safe on 0/multiple
    // matches — never guess where to splice an unattended write).
    let insertPos: number;
    if (anchored) {
      const resolved = await resolveAnchor(doc, anchorText!, projectId);
      if ("error" in resolved) return { reason: resolved.error };
      insertPos = resolved.pos;
    } else {
      insertPos = doc.content.size;
    }
    // 途中の保存を版の条件で検出できるよう、作者と伏線の行は本文と版より後に読む。
    const spans = await loadAuthorshipSpans(sceneId);
    const foreshadowMarks = await loadForeshadowAnchors(sceneId);

    // Build the prose as new paragraph node(s) with the `authorship`
    // (source='ai') mark BAKED INTO the text nodes. Marking by node construction —
    // rather than insertText + an addMark range — guarantees the mark covers
    // exactly the inserted text (an inserted position can remap, making a
    // `pos+text.length` range off by one). Splitting on "\n" turns a
    // multi-paragraph draft into real paragraphs.
    const paragraphType = schema.nodes["paragraph"];
    if (!paragraphType) throw new Error("schema is missing a paragraph node");
    // model is unknown for an external MCP/agent write, so it is left null (honest
    // provenance) rather than spoofing a model id.
    const authorship = schema.marks["authorship"];
    const marks = authorship
      ? [authorship.create({ source: "ai", model: null, traceId: null })]
      : [];
    const paragraphs = text
      .split("\n")
      .map((line) =>
        paragraphType.create(null, line ? schema.text(line, marks) : null),
      );

    const state = EditorState.create({ schema, doc });
    const tr = state.tr;
    // 元の位置に印を重ねる手順も、段落の挿入と一緒に再生できるようにする。
    prepareAuthorshipFallback(doc, spans)?.(tr);
    addMissingForeshadowMarks(tr, foreshadowMarks);
    tr.insert(insertPos, paragraphs);
    return { tr, nextDoc: state.apply(tr).doc };
  };
  let next = await plan(read);
  if (!isAuthoritative()) {
    return { applied: false, reason: "authority-changed" };
  }
  if ("reason" in next) return { applied: false, reason: next.reason! };

  const hasPendingInlineAi = () => {
    const inlineAi = useInlineAiStore.getState();
    // linear の editor は文書の登録が無いので、この場面を表示中の editor かでも見る。
    return (
      inlineAi.status !== "idle" &&
      (inlineAi.activeDocumentKey === encodeDocumentKey(documentKey) ||
        readOpenSceneBodies(sceneId).some(
          ({ editor }) => editor === inlineAi.activeEditor,
        ))
    );
  };
  if (hasPendingInlineAi()) {
    return { applied: false, reason: "inline-ai-pending" };
  }
  // Electron は本文と確定を同じ transaction で書く（see ordering note above）。
  const atomic = isElectron();
  if (!atomic) {
    await agentAcceptProseStage(stagingId);
    if (!isAuthoritative()) {
      return { applied: false, reason: "authority-changed" };
    }
  }
  // A live editor emits replay steps from onTransaction. This headless path
  // instead hands them to the Native body writer so body + canonical doc.step
  // + Narrative Change Feed are one atomic SQLite transaction.
  // 読んだ版を条件に書く（条件を外すと、読みと書きの間の書込みが消える）。
  // Electron で版の条件を拒まれた時は何も書かれていないので、読み直して当て直す。
  let persisted;
  for (let attempt = 1; ; attempt += 1) {
    try {
      persisted = await persistSceneBody(sceneId, next.nextDoc, {
        origin: "ai-apply",
        timelapseSteps: next.tr.steps.map((step) => step.toJSON()),
        unplacedBeatsDoc: read.unplacedBeatsDoc,
        baseVersion: read.version,
        ...(atomic && { proseStagingId: stagingId }),
      });
      break;
    } catch (error) {
      if (!atomic || !isRejectedProseApply(error)) throw error;
      if (error.message.includes("prose staging entry is deferred")) {
        return { applied: false, reason: "deferred" };
      }
      // ほかの適用や手動の採用・破棄が先に確定した。何も書かれていない。
      if (error.message.includes("not in proposed status")) {
        return { applied: false, reason: "already-finalized" };
      }
      if (
        attempt >= WRITE_ATTEMPTS ||
        !/scene content conflict/i.test(error.message)
      ) {
        throw error;
      }
    }
    read = await readScene();
    if (!read) return { applied: false, reason: "authority-changed" };
    next = await plan(read);
    if (!isAuthoritative()) {
      return { applied: false, reason: "authority-changed" };
    }
    if ("reason" in next) return { applied: false, reason: next.reason! };
    if (hasPendingInlineAi()) {
      return { applied: false, reason: "inline-ai-pending" };
    }
  }
  if (!isAuthoritative()) {
    return { applied: false, reason: "authority-changed" };
  }
  handOffSceneVersion(sceneId, {
    from: read.version,
    to: persisted.contentVersion,
    contentJson: persisted.contentJson,
    unplacedBeatsDoc: read.unplacedBeatsDoc,
    foreshadowRows: persisted.foreshadowRows,
  });

  return { applied: true };
}

import { CommandManager, type Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { aiAuthorshipAttrs } from "@/features/attribution/aiAuthorship";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import { markRangeIn } from "@/features/editor/anchorLoads";
import { saveScene } from "@/features/editor/editorSaveRegistry";
import { SCENE_BODY_NOT_DISPATCHED } from "@/features/editor/sceneBodyDispatch";
import { isFileBackedNode } from "@/features/external-mount/externalRootStore";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import {
  handOffSceneVersion,
  readOpenSceneBodies,
} from "@/features/editor/sceneVersionHandoff";
import { resolveAnnotationRange } from "@/features/post-effect/resolveAnnotationRange";
import { scheduleCommittedSceneIndex } from "@/features/semantic-search/sceneIndexAfterSave";
import {
  getSceneVersion,
  loadSceneFull,
  saveSceneContent,
} from "@/features/tree/api";
import { listTreeNodes } from "@/features/tree/treeProjection";
import { debugLog, errorDetail, rootCause } from "@/lib/debugLog";
import { isUnknownIpcOutcomeError } from "@/lib/ipcOutcome";
import { deleteSetup } from "./api";
import {
  getForeshadowBodyWriter,
  publishAuthoritativeForeshadowRows,
} from "./authoritativeRows";
import {
  refreshForeshadowPayoffMarkVersions,
  unsetForeshadowPayoffMarksByForeshadowIds,
} from "./saveAnchors";
import type { ForeshadowRow } from "./types";

// 版の拒否は、履歴の側が版の衝突と判定する文にする。別の文だと、取り消しの失敗で
// 履歴が全部消える。
const bodyConflict = (sceneId: string) =>
  new Error(`foreshadow scene body version conflict: ${sceneId}`);

function rethrowConflict(sceneId: string) {
  return (error: unknown): never => {
    if (/content conflict|version conflict/i.test(rootCause(error)))
      throw bodyConflict(sceneId);
    throw error;
  };
}

export async function prepareForeshadowBody(
  sceneId: string,
  projectId: string,
  expectedVersion?: number,
  editor?: Editor,
) {
  const scope = captureWorkspaceWriteScope(projectId);
  let current = true;
  const isCurrent = () =>
    (current &&= scope.isCurrent() && projectId === getCurrentProjectId());
  await saveScene(sceneId).catch(rethrowConflict(sceneId));
  const read = await loadSceneFull(sceneId);
  const bodies = readOpenSceneBodies(sceneId);
  const target = bodies.find((body) => !editor || body.editor === editor);
  const ai = useInlineAiStore.getState();
  if (
    !isCurrent() ||
    read.projectId !== projectId ||
    // 外部の場面の editor は伏線の印を持たない。行を作る前に断る。
    (editor && (!target || !editor.schema.marks.foreshadowSetup)) ||
    bodies.some((body) => body.dirty) ||
    (target &&
      (target.version !== read.version ||
        (ai.status !== "idle" && ai.activeEditor === target.editor))) ||
    (expectedVersion !== undefined && expectedVersion !== read.version)
  ) {
    throw bodyConflict(sceneId);
  }
  return { ...read, sceneId, isCurrent, state: target?.editor.state };
}

type SceneBody = Awaited<ReturnType<typeof prepareForeshadowBody>>;

// 作成後に場面の版が進むと安全に設置を消せない。準備中に進んだ分は作成前に断る。
export async function assertSceneVersionCurrent(body: SceneBody) {
  getForeshadowBodyWriter();
  if (
    (await getSceneVersion(body.sceneId)) !== body.version ||
    !body.isCurrent()
  )
    throw bodyConflict(body.sceneId);
}

function refreshedDoc(
  sceneId: string,
  doc: Node,
  rows: readonly ForeshadowRow[],
) {
  const tr = EditorState.create({ doc }).tr;
  // 回収が別の場面へ移ったか外れた時、この本文に残る印は前の物。版を進めて書くと、
  // この場面へ付け直してしまう。
  unsetForeshadowPayoffMarksByForeshadowIds(
    (apply) => apply(tr),
    rows
      .filter(({ payoffSceneId }) => payoffSceneId !== sceneId)
      .map(({ id }) => id),
  );
  refreshForeshadowPayoffMarkVersions((apply) => apply(tr), rows);
  return tr.doc;
}

type CreatedSetup = {
  setupId: string;
  row: ForeshadowRow;
  nextDoc: () => Node;
  reload: (foreshadowId: string) => Promise<void>;
  select?: { from: number; to: number };
};

async function removeUnwrittenSetup(
  body: SceneBody,
  before: Node,
  created: CreatedSetup,
) {
  try {
    if (!body.isCurrent()) return;
    const read = await loadSceneFull(body.sceneId);
    if (
      !body.isCurrent() ||
      read.projectId !== body.projectId ||
      read.version !== body.version
    )
      return;
    // 一度も保存していない場面の本文は空で、印も無い。
    if (read.content && read.content !== "{}") {
      const doc = before.type.schema.nodeFromJSON(JSON.parse(read.content));
      if (doc.type !== before.type) return;
      doc.check();
      let marked = false;
      doc.descendants((node) => {
        marked ||= node.marks.some(
          ({ type, attrs }) =>
            type.name === "foreshadowSetup" &&
            attrs.setupId === created.setupId,
        );
      });
      if (marked) return;
    }
    const row = await deleteSetup(created.setupId, created.row.version);
    if (!body.isCurrent()) return;
    if (row) publishAuthoritativeForeshadowRows([row]);
    await created.reload(created.row.id);
  } catch (error) {
    debugLog.error(
      "ForeshadowStore",
      "未保存の設置を削除できませんでした",
      errorDetail(error),
    );
  }
}

/** 挿入採用とその履歴だけは、著者の印を含む挿入前後の本文を持っている。 */
export async function writeInsertedBody(
  body: SceneBody,
  before: Node,
  change: CreatedSetup | { deleted: ForeshadowRow | null },
) {
  const created = "deleted" in change ? undefined : change;
  const row = "deleted" in change ? change.deleted : change.row;
  const rows = row ? [row] : [];
  let after, doc, saved;
  try {
    publishAuthoritativeForeshadowRows(rows);
    after = created ? created.nextDoc() : before;
    doc = refreshedDoc(body.sceneId, after, rows);
    if (!body.isCurrent()) throw bodyConflict(body.sceneId);
    const persistSceneBody = getForeshadowBodyWriter();
    saved = await persistSceneBody(body.sceneId, doc, {
      baseVersion: body.version,
      unplacedBeatsDoc: body.unplacedBeatsDoc,
      canDispatch: body.isCurrent,
      // 画面で消した印はない。印のない行を孤立させず、文書 identity は渡さずに
      // 本文差し替えの間は通常どおり editor を止める。
      writer: "editor-autosave",
      removedForeshadowMarks: { setupIds: [], foreshadowIds: [] },
    });
    if (saved === SCENE_BODY_NOT_DISPATCHED) throw bodyConflict(body.sceneId);
  } catch (error) {
    if (created && !isUnknownIpcOutcomeError(error))
      await removeUnwrittenSetup(body, before, created);
    return rethrowConflict(body.sceneId)(error);
  }
  handOffBody(
    body,
    doc,
    saved.contentJson,
    saved.contentVersion,
    [...rows, ...saved.foreshadowRows],
    created?.select,
  );
  return {
    after,
    version: saved.contentVersion,
    contentJson: saved.contentJson,
  };
}

export async function writeForeshadowBody(
  body: SceneBody,
  doc: Node,
  rows: readonly ForeshadowRow[],
) {
  const { sceneId, version: from, projectId, isCurrent } = body;
  const refreshed = refreshedDoc(sceneId, doc, rows);
  if (!isCurrent()) throw bodyConflict(sceneId);
  const contentJson = JSON.stringify(refreshed.toJSON());
  const { contentVersion } = await saveSceneContent(sceneId, {
    content: contentJson,
    baseVersion: from,
    projectId,
  }).catch(rethrowConflict(sceneId));
  if (isCurrent()) scheduleCommittedSceneIndex(sceneId);
  handOffBody(body, refreshed, contentJson, contentVersion, rows);
  return { version: contentVersion, contentJson };
}

function handOffBody(
  body: SceneBody,
  doc: Node,
  contentJson: string,
  contentVersion: number,
  foreshadowRows: readonly ForeshadowRow[],
  select?: { from: number; to: number },
) {
  const { sceneId, version: from } = body;
  if (body.isCurrent()) {
    // 本文の差し替えは選択を末尾へ動かす。選択の指定があるか、長さが同じ
    // （印だけの変更）なら、差し替えの後に戻す。
    const size = doc.content.size;
    const open = readOpenSceneBodies(sceneId).map(({ editor }) => ({
      editor,
      keep:
        select ??
        (editor.state.doc.content.size === size
          ? editor.state.selection
          : null),
    }));
    handOffSceneVersion(sceneId, {
      from,
      to: contentVersion,
      contentJson,
      unplacedBeatsDoc: body.unplacedBeatsDoc,
      foreshadowRows,
    });
    for (const { editor, keep } of open)
      if (keep && !editor.isDestroyed && editor.state.doc.content.size === size)
        editor.commands.setTextSelection({ from: keep.from, to: keep.to });
  }
}

export function insertForeshadowText(
  editor: Editor,
  state: EditorState,
  text: string,
  attrs: object,
): Node {
  const tr = state.tr.setMeta("programmaticInsert", true);
  const { from } = state.selection;
  const inserted = new CommandManager({ editor, state })
    .createChain(tr)
    .insertContentAt(from, text)
    .setTextSelection({ from, to: from + text.length })
    .setMark("foreshadowSetup", attrs)
    .setMark("authorship", aiAuthorshipAttrs())
    .run();
  if (!inserted || !tr.docChanged)
    throw new Error("Foreshadow insertion failed");
  return tr.doc;
}

/** 設置の印を付ける本文。開いていない場面は、保存済みの本文を読む。 */
export async function prepareSetupBody(
  sceneId: string,
  projectId: string,
): Promise<SceneBody> {
  const body = await prepareForeshadowBody(sceneId, projectId);
  const node = listTreeNodes().find(({ id }) => id === sceneId);
  // 外部の file の本文は伏線の印を持たない。
  if (body.state || !node || isFileBackedNode(node.sourceUri)) return body;
  const { readStoredSceneState } =
    await import("@/features/editor/document/storedSceneState");
  return { ...body, state: readStoredSceneState(body.content) };
}

/** AI が引用した文の範囲。何か所もある時は、AI の概算の位置に一番近い所。 */
export function findQuotedRange(
  body: SceneBody,
  quote: string,
  hint: { from: number; to: number },
) {
  const { doc, schema } = body.state ?? {};
  if (!doc || !schema?.marks.foreshadowSetup) return null;
  return resolveAnnotationRange(doc, {
    rangeStart: hint.from,
    rangeEnd: hint.to,
    textSnapshot: quote,
  });
}

/**
 * 設置の印を本文に付ける。範囲が無ければ外す。別の設置の印がある文には付けない
 * （同じ種類の印は重ねられず、付けると元の設置が孤立になる）。
 */
export async function writeSetupBody(
  body: SceneBody,
  row: ForeshadowRow,
  setupId: string,
  range?: { from: number; to: number },
) {
  const mark = body.state?.schema.marks.foreshadowSetup?.create({
    setupId,
    foreshadowId: row.id,
    baseVersion: row.version,
  });
  if (!body.state || !mark) return;
  const { tr, doc } = body.state;
  if (range) {
    let covered = false;
    doc.nodesBetween(range.from, range.to, (node) => {
      covered ||= node.marks.some(({ type }) => type === mark.type);
    });
    if (covered) return;
    tr.addMark(range.from, range.to, mark);
  } else {
    doc.descendants((node, pos) => {
      for (const found of node.marks)
        if (found.type === mark.type && found.attrs.setupId === setupId)
          tr.removeMark(pos, pos + node.nodeSize, found);
    });
  }
  if (tr.docChanged) await writeForeshadowBody(body, tr.doc, [row]);
}

export async function writePayoffBody(body: SceneBody, row: ForeshadowRow) {
  if (!body.state?.schema.marks.foreshadowPayoff) return;
  const tr = body.state.tr;
  if (
    row.payoffSceneId === body.sceneId &&
    row.payoffFromPos != null &&
    row.payoffToPos != null
  ) {
    const range = markRangeIn(tr.doc, row.payoffFromPos, row.payoffToPos);
    if (range)
      tr.addMark(
        range.from,
        range.to,
        body.state.schema.marks.foreshadowPayoff!.create({
          foreshadowId: row.id,
          baseVersion: row.version,
        }),
      );
  } else {
    unsetForeshadowPayoffMarksByForeshadowIds((apply) => apply(tr), [row.id]);
  }
  await writeForeshadowBody(body, tr.doc, [row]);
}

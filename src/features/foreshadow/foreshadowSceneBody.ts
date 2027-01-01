import { CommandManager, type Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { aiAuthorshipAttrs } from "@/features/attribution/aiAuthorship";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import { markRangeIn } from "@/features/editor/anchorLoads";
import { saveScene } from "@/features/editor/editorSaveRegistry";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import {
  handOffSceneVersion,
  readOpenSceneBodies,
} from "@/features/editor/sceneVersionHandoff";
import { scheduleCommittedSceneIndex } from "@/features/semantic-search/sceneIndexAfterSave";
import { loadSceneFull, saveSceneContent } from "@/features/tree/api";
import { rootCause } from "@/lib/debugLog";
import { publishAuthoritativeForeshadowRows } from "./authoritativeRows";
import {
  refreshForeshadowPayoffMarkVersions,
  saveForeshadowAnchors,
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
  const isCurrent = () =>
    scope.isCurrent() && projectId === getCurrentProjectId();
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

export async function writeForeshadowBody(
  body: SceneBody,
  doc: Node,
  rows: readonly ForeshadowRow[],
  saveAnchors = false,
  select?: { from: number; to: number },
) {
  const { sceneId, version: from, projectId, isCurrent } = body;
  const tr = EditorState.create({ doc }).tr;
  refreshForeshadowPayoffMarkVersions((apply) => apply(tr), rows);
  if (!isCurrent()) throw bodyConflict(sceneId);
  const anchoredRows = saveAnchors
    ? await saveForeshadowAnchors(sceneId, tr.doc)
    : [];
  if (!isCurrent()) throw bodyConflict(sceneId);
  publishAuthoritativeForeshadowRows(anchoredRows);
  const contentJson = JSON.stringify(tr.doc.toJSON());
  const { contentVersion } = await saveSceneContent(sceneId, {
    content: contentJson,
    baseVersion: from,
    projectId,
  }).catch(rethrowConflict(sceneId));
  if (isCurrent()) {
    scheduleCommittedSceneIndex(sceneId);
    // 本文の差し替えは選択を末尾へ動かす。選択の指定があるか、長さが同じ
    // （印だけの変更）なら、差し替えの後に戻す。
    const size = tr.doc.content.size;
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
      foreshadowRows: [...rows, ...anchoredRows],
    });
    for (const { editor, keep } of open)
      if (keep && !editor.isDestroyed && editor.state.doc.content.size === size)
        editor.commands.setTextSelection({ from: keep.from, to: keep.to });
  }
  return { version: contentVersion, contentJson };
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

/**
 * 各 feature store の delete アクションから呼ばれるキャプチャ API。
 * 設計書 §4-B / §16.2-16.4。
 *
 * 内部で subKind に応じた payload を組み立て、`previewText` / `previewMeta` を
 * 用意して `trashBinStore.enqueuePending` を呼ぶ。tempId は呼び出し側が生成し、
 * Global Undo の undo callback 内で `cancelPending({tempId})` を呼ぶことで
 * 1500ms 以内 Ctrl+Z を吸収できる。
 */

import type { JSONContent } from "@tiptap/core";
import type {
  DeletedSnippetFields,
  LinkSnapshot,
} from "../../../electron/shared/ipcContract.js";
import { extractPlainText } from "@/features/codex/prosemirrorTextExtractor";
import { tiptapContentFromDb } from "@/lib/tiptapContent";
import { summaryPlain } from "@/../electron/shared/summaryDocument";
import type { CodexEntry } from "@/features/codex/api";
import type { Snippet } from "@/features/snippets/api";
import type { MapSticky, MapNodePosition } from "@/db/schema";
import type { ForeshadowRow } from "@/features/foreshadow/types";
import type { EditorSticky } from "@/features/editor/stickies/editorStickyTypes";
import type { CodexPhaseSnapshot } from "./codexPhaseSnapshot";
import { readSnippetBody } from "./snippetBodyReader";
import { useTrashBinStore } from "./trashBinStore";
import type {
  CodexEntryPayload,
  ForeshadowPayload,
  GridChapterPayload,
  MapStickyPayload,
  ScenePayload,
  SceneRestoreFields,
  SnippetPayload,
  TrashStickyPayload,
} from "./types";

const PREVIEW_TEXT_MAX = 500;
const BODY_PREVIEW_MAX = 60;

/**
 * Cancel a deferred trash capture when the owning feature undo wins. Returns
 * true when the capture was still pending, false when it had already been
 * written to the Trash. A write already in flight is still pending until it
 * returns: cancelling then returns true but the write completes.
 */
export function cancelPendingTrash(tempId: string): boolean {
  return useTrashBinStore.getState().cancelPending({ tempId });
}

/** 復元に要る欄だけを残す。付箋が無ければ欄ごと足さない。 */
function stickyField(stickies: readonly EditorSticky[] | undefined): {
  stickies?: TrashStickyPayload[];
} {
  if (!stickies?.length) return {};
  return {
    stickies: stickies.map((sticky) => ({
      body: sticky.body,
      paletteId: sticky.paletteId,
      colorSlot: sticky.colorSlot,
      inlineOffset: sticky.inlineOffset,
      blockOffset: sticky.blockOffset,
      zIndex: sticky.zIndex,
    })),
  };
}

/** Codex の項目の付箋のうち、指定の段階（null は項目の base）の分。 */
function codexStickiesOf(
  stickies: readonly EditorSticky[] | undefined,
  phaseId: string | null,
): EditorSticky[] | undefined {
  return stickies?.filter(
    (sticky) =>
      sticky.documentKey.kind === "codex" &&
      sticky.documentKey.phaseId === phaseId,
  );
}

/**
 * Codex のフェーズの欄。読めたら（0 件でも）`phases`、読めなかったら `phasesUnreadable`。
 * 読んでいない呼び出し（undefined）は欄を足さない（旧い記録と同じ形）。
 */
function phaseFields(
  phases: CodexPhaseSnapshot | undefined,
  stickies: readonly EditorSticky[] | undefined,
): Pick<CodexEntryPayload, "phases" | "phasesUnreadable"> {
  if (phases === undefined) return {};
  if (phases === "unreadable") return { phasesUnreadable: true };
  return {
    phases: phases.map((phase) => ({
      ...phase,
      ...stickyField(codexStickiesOf(stickies, phase.id)),
    })),
  };
}

/**
 * Scene キャプチャ用の input shape。`TreeNode` (api.ts の row 型) と
 * `TreeNodeData` (treeStore の in-memory 表現) の両方から作れるように、
 * 必要フィールドだけを抜き出した型にする。
 * `unplacedBeatsDoc` は TreeNodeData には載っていないので別途渡す。
 */
export interface SceneCaptureNodeInput {
  id: string;
  projectId: string;
  title: string;
  parentId: string | null;
  nodeType: string;
  synopsis: string | null;
  status: string | null;
  sortOrder: string;
  storyTimeOrder: string | null;
  storyTimeLabel: string | null;
  povCharacterId: string | null;
  locationId: string | null;
  charCount: number;
}

function truncate(text: string, max: number): string {
  if ([...text].length <= max) return text;
  return [...text].slice(0, max).join("") + "…";
}

/**
 * 「実質空」判定: 渡された文字列群がすべて空白のみなら true。
 * 設計書通り「無題かつ本文 0 文字」の deletion をゴミ箱に積み上げない。
 */
function allBlank(...parts: Array<string | null | undefined>): boolean {
  return parts.every((p) => !p || p.trim().length === 0);
}

/** ルビの親文字は text ではなく atom の attrs にある。 */
function hasRubyBase(content: string): boolean {
  const doc = tiptapContentFromDb(content);
  function visit(node: JSONContent): boolean {
    if (node.type === "ruby") {
      const base = node.attrs?.base;
      return typeof base === "string" && !allBlank(base);
    }
    return Array.isArray(node.content) && node.content.some(visit);
  }
  return typeof doc !== "string" && visit(doc);
}

/** 設定・断片の退避時だけ、doc の text とルビの親文字を出現順に拾う。 */
function captureBodyText(
  raw: string,
  fallback: (raw: string) => string,
): string {
  const doc = tiptapContentFromDb(raw);
  if (typeof doc === "string" || doc.type !== "doc") return fallback(raw);

  const parts: string[] = [];
  function visit(node: JSONContent) {
    const text = node.type === "ruby" ? node.attrs?.base : node.text;
    if (typeof text === "string") parts.push(text);
    if (Array.isArray(node.content)) node.content.forEach(visit);
  }
  visit(doc);
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function hasLinks(snapshot?: LinkSnapshot): boolean {
  return !!snapshot && (snapshot.count > 0 || snapshot.unreadable > 0);
}

export interface CaptureSceneOpts {
  linkSnapshot?: LinkSnapshot;
  projectId: string;
  node: SceneCaptureNodeInput;
  /** ProseMirror JSON serialized (treeApi.loadSceneContent の戻り値) */
  content: string;
  /** unplacedBeatsDoc — TreeNodeData には載っていないので呼び出し側で渡す。未指定なら "[]" */
  beats?: string;
  sceneFields?: SceneRestoreFields;
  unplacedBeatsUnreadable?: boolean;
  /** 親フォルダの表示名 (削除時点の値、Tree から解決して渡す) */
  folderHintName: string | null;
  tempId: string;
  /** 削除の直前に読んだ付箋 */
  stickies?: readonly EditorSticky[];
}

function arrayLength(doc: unknown): number | null {
  if (typeof doc !== "string") return null;
  try {
    const items: unknown = JSON.parse(doc);
    return Array.isArray(items) ? items.length : null;
  } catch {
    return null;
  }
}

/** 未配置ビートの件数（読めない時は null）。 */
export function unplacedBeatCount(doc: unknown): number | null {
  return arrayLength(doc);
}

export function captureSceneDeletion(opts: CaptureSceneOpts): void {
  const {
    projectId,
    node,
    content,
    beats,
    sceneFields,
    folderHintName,
    tempId,
  } = opts;

  // フォルダ自体はゴミ箱に入れない (中の scene のみが trash に積まれる仕様)。
  // 万一フォルダで呼ばれても黙って無視する。
  if (node.nodeType === "folder") return;

  const bodyText = extractPlainText(content);
  const kept = stickyField(opts.stickies);
  // タイトルには既定名が入るため判定に含めない。
  if (
    allBlank(
      bodyText,
      node.synopsis,
      sceneFields?.intent,
      node.povCharacterId,
      node.locationId,
    ) &&
    !hasLinks(opts.linkSnapshot) &&
    !sceneFields?.chroniclePrecision &&
    !sceneFields?.chronicleUnreadable &&
    !sceneFields?.aliasesUnreadable &&
    !kept.stickies &&
    !opts.unplacedBeatsUnreadable &&
    !unplacedBeatCount(beats) &&
    !hasRubyBase(content)
  )
    return;
  const bodyPreview = truncate(bodyText, BODY_PREVIEW_MAX);
  const previewText = truncate(node.title || bodyPreview, PREVIEW_TEXT_MAX);

  const payload: ScenePayload = {
    originalId: node.id,
    title: node.title,
    // 本文が読めなかった時は空文字になる。空の本文でないと復元できない。
    body: content || "{}",
    beats: beats ?? "[]",
    ...sceneFields,
    ...(opts.unplacedBeatsUnreadable ? { unplacedBeatsUnreadable: true } : {}),
    povCharacterId: node.povCharacterId ?? null,
    folderHintId: node.parentId ?? null,
    folderHintName,
    metadata: {
      synopsis: node.synopsis ?? null,
      status: node.status ?? null,
      nodeType: node.nodeType as "scene" | "folder" | "note",
      locationId: node.locationId ?? null,
      sortOrder: node.sortOrder,
      storyTimeOrder: node.storyTimeOrder ?? null,
      storyTimeLabel: node.storyTimeLabel ?? null,
    },
    charCount: node.charCount,
    ...kept,
  };

  useTrashBinStore.getState().enqueuePending(
    {
      projectId,
      kind: "structure-item",
      subKind: "scene",
      linkReceiptId: opts.linkSnapshot?.receiptId,
      originSceneId: null,
      originCodexId: null,
      previewText,
      previewMeta: {
        folderName: folderHintName,
        bodyPreview,
        nodeType: node.nodeType,
      },
      payload,
    },
    { tempId },
  );
}

export interface CaptureGridChapterOpts {
  projectId: string;
  node: SceneCaptureNodeInput;
  folderHintName: string | null;
  tempId: string;
}

export function captureGridChapterDeletion(opts: CaptureGridChapterOpts): void {
  const { projectId, node, folderHintName, tempId } = opts;
  // 無題の空 folder は保存しない
  if (allBlank(node.title)) return;
  const previewText = truncate(node.title, PREVIEW_TEXT_MAX);

  const payload: GridChapterPayload = {
    originalId: node.id,
    title: node.title,
    parentId: node.parentId ?? null,
    sortOrder: node.sortOrder,
    metadata: {
      synopsis: node.synopsis ?? null,
      status: node.status ?? null,
      storyTimeOrder: node.storyTimeOrder ?? null,
      storyTimeLabel: node.storyTimeLabel ?? null,
    },
  };

  useTrashBinStore.getState().enqueuePending(
    {
      projectId,
      kind: "structure-item",
      subKind: "grid-chapter",
      originSceneId: null,
      originCodexId: null,
      previewText,
      previewMeta: {
        folderName: folderHintName,
      },
      payload,
    },
    { tempId },
  );
}

export interface CaptureCodexOpts {
  linkSnapshot?: LinkSnapshot;
  projectId: string;
  entry: CodexEntry;
  /** Codex 種別の表示用ラベル (e.g. "Character") — meta 表示に使う */
  categoryLabel: string | null;
  /** Codex 種別のアイコン名 (Lucide) — meta 表示に使う */
  iconName: string | null;
  tempId: string;
  /** 削除の応答にある付箋 */
  stickies?: readonly EditorSticky[];
  stickiesUnreadable?: boolean;
  /** 削除の応答から作った段階の控え */
  phases?: CodexPhaseSnapshot;
}

export function captureCodexDeletion(opts: CaptureCodexOpts): void {
  const { projectId, entry, categoryLabel, iconName, tempId } = opts;
  const summary = summaryPlain(entry.summary ?? "");
  const bodyText = captureBodyText(entry.content ?? "", extractPlainText);
  // base の付箋は記録の直下に、段階の付箋はその段階の欄の中に残す。
  const kept = stickyField(codexStickiesOf(opts.stickies, null));
  const phaseData = phaseFields(opts.phases, opts.stickies);
  const hasPhaseData =
    phaseData.phasesUnreadable === true || (phaseData.phases?.length ?? 0) > 0;
  // 名前は初期値でも埋まるため判定に含めない。空の読みは {} で保存される。
  const readings = entry.readings?.trim();
  const notes = entry.notes?.trim();
  if (
    allBlank(summary, bodyText, entry.icon, entry.parentId) &&
    !hasLinks(opts.linkSnapshot) &&
    (!readings || readings === "{}") &&
    !arrayLength(entry.aliases) &&
    !arrayLength(entry.tagsCache) &&
    !kept.stickies &&
    !opts.stickiesUnreadable &&
    !hasPhaseData &&
    (!notes || notes === "[]" || allBlank(readSnippetBody(notes)))
  ) {
    return;
  }
  const bodyPreview = truncate(bodyText, BODY_PREVIEW_MAX);
  const previewText = truncate(
    entry.name || summary || bodyPreview,
    PREVIEW_TEXT_MAX,
  );

  const payload: CodexEntryPayload = {
    originalId: entry.id,
    name: entry.name,
    category: entry.type,
    body: entry.content ?? "{}",
    summary: entry.summary ?? null,
    aliases: entry.aliases ?? null,
    excludedAliases: entry.excludedAliases ?? null,
    readings: entry.readings ?? null,
    tagsCache: entry.tagsCache ?? null,
    sourceChatMessageId: entry.sourceChatMessageId ?? null,
    icon: entry.icon ?? null,
    notes: entry.notes ?? null,
    contextMode: entry.contextMode,
    childrenBudget: entry.childrenBudget,
    parentId: entry.parentId ?? null,
    fields: [],
    links: [],
    imageRefs: [],
    ...kept,
    ...(opts.stickiesUnreadable ? { stickiesUnreadable: true } : {}),
    ...phaseData,
  };

  useTrashBinStore.getState().enqueuePending(
    {
      projectId,
      kind: "structure-item",
      subKind: "codex-entry",
      linkReceiptId: opts.linkSnapshot?.receiptId,
      originSceneId: null,
      originCodexId: null,
      previewText,
      previewMeta: {
        categoryLabel,
        iconName,
        bodyPreview,
        category: entry.type,
      },
      payload,
    },
    { tempId },
  );
}

export interface CaptureSnippetOpts extends DeletedSnippetFields {
  projectId: string;
  snippet: Snippet;
  tempId: string;
  /** 削除の直前に読んだ付箋 */
  stickies?: readonly EditorSticky[];
}

export function captureSnippetDeletion(opts: CaptureSnippetOpts): void {
  const { projectId, snippet, tempId } = opts;
  const bodyText = captureBodyText(snippet.content, readSnippetBody);
  const kept = stickyField(opts.stickies);
  if (
    allBlank(bodyText, snippet.sceneId) &&
    !hasLinks(opts.linkSnapshot) &&
    !kept.stickies &&
    !arrayLength(snippet.tagsCache)
  )
    return;
  const bodyPreview = truncate(
    bodyText.replace(/\s+/g, " ").trim(),
    BODY_PREVIEW_MAX,
  );
  const previewText = truncate(snippet.title || bodyPreview, PREVIEW_TEXT_MAX);

  const payload: SnippetPayload = {
    originalId: snippet.id,
    title: snippet.title,
    body: snippet.content ?? "{}",
    tags: snippet.tagsCache ?? null,
    contentSource: snippet.contentSource ?? null,
    sceneId: snippet.sceneId ?? null,
    usageCount: opts.usageCount,
    sourceChatMessageId: opts.sourceChatMessageId,
    ...kept,
  };

  useTrashBinStore.getState().enqueuePending(
    {
      projectId,
      kind: "structure-item",
      subKind: "snippet",
      linkReceiptId: opts.linkSnapshot?.receiptId,
      originSceneId: null,
      originCodexId: null,
      previewText,
      previewMeta: {
        bodyPreview,
        tagsCache: snippet.tagsCache ?? null,
      },
      payload,
    },
    { tempId },
  );
}

export interface CaptureMapStickyOpts {
  projectId: string;
  sticky: MapSticky;
  position: MapNodePosition;
  tempId: string;
  authorship: {
    aiDerived: number;
    aiBranchId: string | null;
    spans: MapStickyPayload["authorshipSpans"];
  };
}

export function captureMapStickyDeletion(opts: CaptureMapStickyOpts): void {
  const { projectId, sticky, position, tempId, authorship } = opts;
  const bodyText = extractPlainText(sticky.body ?? "");
  // previewText + 本文の両方が空の Sticky は保存しない。
  // タイトルはデフォルト名で常に埋まっているため判定に含めない。
  if (allBlank(sticky.previewText, bodyText)) return;
  const bodyPreview = truncate(bodyText, BODY_PREVIEW_MAX);
  const previewText = truncate(
    sticky.title || sticky.previewText || bodyPreview,
    PREVIEW_TEXT_MAX,
  );

  const payload: MapStickyPayload = {
    originalId: sticky.id,
    boardId: sticky.boardId,
    title: sticky.title ?? null,
    body: sticky.body ?? '{"type":"doc","content":[]}',
    previewText: sticky.previewText ?? null,
    paletteId: sticky.paletteId,
    colorSlot: sticky.colorSlot,
    x: position.x,
    y: position.y,
    pinned: Boolean(position.pinned),
    zIndex: position.zIndex,
    aiDerived: authorship.aiDerived,
    aiBranchId: authorship.aiBranchId,
    authorshipSpans: authorship.spans,
  };

  useTrashBinStore.getState().enqueuePending(
    {
      projectId,
      kind: "structure-item",
      subKind: "map-sticky",
      originSceneId: null,
      originCodexId: null,
      previewText,
      previewMeta: {
        bodyPreview,
        paletteId: sticky.paletteId,
        colorSlot: sticky.colorSlot,
      },
      payload,
    },
    { tempId },
  );
}

export interface CaptureForeshadowOpts {
  projectId: string;
  foreshadow: ForeshadowRow;
  linkCount?: number;
  tempId: string;
}

export function captureForeshadowDeletion(opts: CaptureForeshadowOpts): void {
  const { projectId, foreshadow, tempId } = opts;
  // 回収先の場面が消えても、位置だけ残ることがある。
  const hasPayoffRange =
    foreshadow.payoffFromPos != null && foreshadow.payoffToPos != null;
  if (
    allBlank(foreshadow.intent, foreshadow.notes, foreshadow.payoffSceneId) &&
    !hasPayoffRange &&
    (opts.linkCount ?? 0) <= 0
  )
    return;
  const previewText = truncate(
    foreshadow.title || foreshadow.intent || "",
    PREVIEW_TEXT_MAX,
  );

  const payload: ForeshadowPayload = {
    originalId: foreshadow.id,
    projectId: foreshadow.projectId,
    title: foreshadow.title,
    intent: foreshadow.intent ?? null,
    notes: foreshadow.notes ?? null,
    payoffSceneRef: foreshadow.payoffSceneId ?? null,
    payoffFromPos: foreshadow.payoffFromPos ?? null,
    payoffToPos: foreshadow.payoffToPos ?? null,
    payoffConfirmed: foreshadow.payoffConfirmed,
    abandoned: foreshadow.abandoned,
    secret: foreshadow.secret,
    loadBearing: foreshadow.loadBearing ?? null,
    codexLinkDirtyAt: foreshadow.codexLinkDirtyAt?.getTime() ?? null,
  };

  useTrashBinStore.getState().enqueuePending(
    {
      projectId,
      kind: "structure-item",
      subKind: "foreshadow",
      originSceneId: null,
      originCodexId: null,
      previewText,
      previewMeta: {
        intent: foreshadow.intent ?? null,
        loadBearing: foreshadow.loadBearing ?? null,
        abandoned: foreshadow.abandoned,
      },
      payload,
    },
    { tempId },
  );
}

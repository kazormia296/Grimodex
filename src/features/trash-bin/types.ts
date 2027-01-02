/**
 * ゴミ箱パネルの型定義（設計書 v3 §3 / §16）。
 *
 * Phase 1 では `kind: "text-fragment"` のみ書き込まれる。
 * 構造アイテム (`scene` / `codex-entry` / ...) は Phase 4-5 で追加。
 */

import type {
  DeletedCodexPhase,
  DeletedSnippetFields,
} from "../../../electron/shared/ipcContract.js";

export type TrashKind = "text-fragment" | "structure-item";

export type TrashSubKind =
  | "text-fragment"
  | "scene"
  | "codex-entry"
  | "snippet"
  | "map-sticky"
  | "foreshadow"
  | "grid-chapter";

export type TrashSpanSource = "human" | "ai" | "unknown";

export interface TrashSpan {
  text: string;
  source: TrashSpanSource;
  model: string | null;
  chatMessageId: string | null;
  traceId: string | null;
  timestamp: string | null;
  /**
   * ルビの親文字の span にだけ付く読み（ルビの annotation）。
   * 古い版の記録には無い。読みの無い span には欄を書かない。
   */
  ruby?: string;
  /**
   * 親文字の中で作者の印が混ざるルビの、文字ごとの元の印（ルビの baseAuthorship）。
   * 混ざらないルビと、古い版の記録には無い。
   */
  rubyAuthorship?: unknown[];
}

export interface TextFragmentPayload {
  text: string;
  spans: TrashSpan[];
}

// 設計書 §16.2: Scene 削除のスナップショット。
// 復元時は新 ID を発行し、folderHintId が現存しない場合はルートに戻す。
/**
 * ゴミ箱の記録に残す Editor の付箋。持ち主を復元する時に、Native が新しい
 * 持ち主の付箋として作り直す。どの持ち主のものかは記録そのものが決める。
 */
export interface TrashStickyPayload {
  body: string;
  paletteId: string;
  colorSlot: number;
  inlineOffset: number;
  blockOffset: number;
  zIndex: number;
}

export const SCENE_RESTORE_KEYS = [
  "intent",
  "chronicleStartTime",
  "chronicleStartMinute",
  "chronicleStartGranularity",
  "chronicleEndTime",
  "chronicleEndMinute",
  "chronicleEndGranularity",
  "chroniclePrecision",
  "aliases",
  "excludedAliases",
] as const;

export interface SceneRestoreFields {
  intent?: string;
  chronicleStartTime?: number;
  chronicleStartMinute?: number;
  chronicleStartGranularity?: string;
  chronicleEndTime?: number;
  chronicleEndMinute?: number;
  chronicleEndGranularity?: string;
  chroniclePrecision?: string;
  chronicleUnreadable?: true;
  aliasesUnreadable?: true;
  aliases?: string;
  excludedAliases?: string;
}

export interface ScenePayload extends SceneRestoreFields {
  originalId: string;
  stickies?: TrashStickyPayload[];
  title: string;
  body: string; // ProseMirror JSON を JSON.stringify したもの
  /** unplacedBeatsDoc (JSON 配列) を生のまま保持 */
  beats: string;
  /** 未配置ビートを読めず、beats に代わりの "[]" を入れた場合のみ。 */
  unplacedBeatsUnreadable?: true;
  povCharacterId: string | null;
  folderHintId: string | null;
  folderHintName: string | null;
  /** synopsis / status / storyTimeOrder / locationId 等の補助情報 */
  metadata: {
    synopsis: string | null;
    status: string | null;
    nodeType: "scene" | "folder" | "note";
    locationId: string | null;
    sortOrder: string;
    storyTimeOrder: string | null;
    storyTimeLabel: string | null;
  };
  charCount: number;
}

/** 削除時の段階に、その段階の付箋を添える。 */
export interface TrashCodexPhasePayload extends DeletedCodexPhase {
  /** この段階の付箋。持ち主の付箋と同じ欄だけを写す。無ければ欄ごと無い。 */
  stickies?: TrashStickyPayload[];
}

// 設計書 §16.3: CodexEntry 削除のスナップショット。
// fields/links は schema に存在しないため Phase 4 では取り扱わない (空配列)。
export interface CodexEntryPayload {
  originalId: string;
  stickies?: TrashStickyPayload[];
  stickiesUnreadable?: true;
  /**
   * 削除時の段階（hidden を含む全列）。読めて 0 件なら空配列。
   * 旧い記録（この欄の追加前）には無く、復元は今まで通りフェーズなしで戻す。
   */
  phases?: TrashCodexPhasePayload[];
  /**
   * フェーズの読み出しに失敗した。状態を確定できないため、戻す時は項目ごと hidden
   * （AI に渡さない）にして、利用者に知らせる。
   */
  phasesUnreadable?: true;
  name: string;
  /** schema 上の type カラム (Codex 種別 slug) */
  category: string;
  body: string;
  summary: string | null;
  aliases: string | null; // schema は JSON 文字列で保持
  excludedAliases: string | null;
  readings?: string | null;
  tagsCache?: string | null;
  sourceChatMessageId?: string | null;
  icon: string | null;
  notes: string | null;
  contextMode: string;
  childrenBudget: string;
  parentId: string | null;
  /** 設計書互換のため空配列で常に存在させる */
  fields: never[];
  links: never[];
  imageRefs: never[];
}

// 設計書 §16.4: Snippet 削除のスナップショット。
export interface SnippetPayload extends DeletedSnippetFields {
  originalId: string;
  stickies?: TrashStickyPayload[];
  title: string;
  body: string;
  /** schema の tagsCache (JSON 文字列) を生で保持 */
  tags: string | null;
  contentSource: string | null;
  sceneId: string | null;
}

// 設計書 §16.5: Map Sticky 削除のスナップショット。
// 実 schema は body(PM JSON) + previewText + paletteId/colorSlot で、座標は
// mapNodePositions 別テーブル。x/y/zIndex/pinned はその行から取り込む。
export interface MapStickyPayload {
  originalId: string;
  boardId: string;
  title: string | null;
  body: string;
  previewText: string | null;
  paletteId: string;
  colorSlot: number;
  x: number;
  y: number;
  pinned: boolean;
  zIndex: number;
  /** 控えの鍵。AI 由来の付箋かどうか（0/1）。所属の枝は、戻す時に今の板に有る時だけ戻す。 */
  aiDerived: number;
  aiBranchId: string | null;
  /** 付箋単位の span の行。鍵が無い古い控えは、本文の AI・不明の印から行を作る（印が無ければ人として戻す）。 */
  authorshipSpans: {
    source: "human" | "ai" | "unknown";
    fromPos: number;
    toPos: number;
    model: string | null;
    timestamp: string | null;
    chatMsgId: string | null;
    traceId: string | null;
  }[];
}

// 設計書 §16.6: Foreshadow 削除のスナップショット。
// foreshadowSetups は CASCADE で消えるため、本 entry では parent row のみ保持し
// setups は復元しない（foreshadowStore.remove と同じ方針）。
export interface ForeshadowPayload {
  originalId: string;
  projectId: string;
  title: string;
  intent: string | null;
  notes: string | null;
  payoffSceneRef: string | null;
  payoffFromPos: number | null;
  payoffToPos: number | null;
  payoffConfirmed: boolean;
  abandoned: boolean;
  /** Optional only for persisted Trash rows captured before this field existed. */
  secret?: boolean;
  loadBearing: string | null;
  /** Epoch milliseconds; optional for backward-compatible persisted payloads. */
  codexLinkDirtyAt?: number | null;
}

// 設計書 §16.8: Grid Chapter 実体は treeNodes(nodeType="folder")。
// scene 用の ScenePayload とほぼ同形だが subKind 分岐の明確化のため別型。
export interface GridChapterPayload {
  originalId: string;
  title: string;
  parentId: string | null;
  sortOrder: string;
  metadata: Record<string, unknown>;
}

export type StructureItemPayload =
  | ScenePayload
  | CodexEntryPayload
  | SnippetPayload
  | MapStickyPayload
  | ForeshadowPayload
  | GridChapterPayload;

export type TrashPayload = TextFragmentPayload | StructureItemPayload;

export interface TrashOrigin {
  kind: "scene" | "codex" | "snippet" | "sticky";
  id: string;
}

export interface TrashItemData {
  id: string;
  projectId: string;
  kind: TrashKind;
  subKind: TrashSubKind;
  originSceneId: string | null;
  originCodexId: string | null;
  previewText: string;
  previewMeta: Record<string, unknown> | null;
  payload: TrashPayload;
  charCount: number;
  isInteresting: boolean;
  deletedAt: string;
}

/**
 * `addItem` の入力。永続 ID / `charCount` / `isInteresting` は store/API 側で計算。
 */
export interface TrashItemInput {
  linkReceiptId?: string;
  projectId: string;
  kind: TrashKind;
  subKind: TrashSubKind;
  originSceneId: string | null;
  originCodexId: string | null;
  previewText: string;
  previewMeta: Record<string, unknown> | null;
  payload: TrashPayload;
}

/**
 * Undo 1500ms 吸収用の保留アイテム。
 * 設計書 §4-A の `PendingTrashItem`。
 */
export interface PendingTrashItem {
  tempId: string;
  data: TrashItemInput;
  expireAt: number; // Date.now() + UNDO_ABSORB_WINDOW_MS
  /** プラグインのソース判別用 (any source エディタ単位の cancel に使う) */
  originSceneId: string | null;
  originCodexId: string | null;
}

export const UNDO_ABSORB_WINDOW_MS = 1500;

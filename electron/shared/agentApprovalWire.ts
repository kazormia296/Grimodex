/**
 * Gate A2（AI の書き換えを作者が承認してから実行する）の内部通信と、
 * 承認カードの表示の型。型だけを置き、実行時の値は置かない。
 *
 * 通信は 4 本（確認の記録の問 111）。本文を返すのは、カードの中身を返す 1 本だけ。
 * - begin（画面 → main）：legacy の経路だけが使う。決着まで返らない。
 *   Mastra の経路は main が交換を直接呼ぶので、画面は残りの 3 本だけを使う。
 * - changed（main → 画面の通知）
 * - get（画面 → main）
 * - answer（画面 → main）
 *
 * 画面から受けるのは ID と判断だけで、書き換えの引数と版は main が自分で
 * 確かめた値を使う。
 *
 * 判断の記録：docs/plans/gate-a2-approval-decisions.md
 */
import type { ApprovalResolution } from "./agentRunTypes.js";

/**
 * begin の要求。道具の引数・対象の読みは、main が応答の時点で受けて
 * 持っているものを使う。
 */
export interface AgentApprovalBeginRequest {
  readonly executionId: string;
  readonly toolCallId: string;
}

/** 承認の後だけ発行する一回限りの実行の許可。今の書き込みの許可と同じ形。 */
export interface AgentApprovalGrant {
  readonly capability: string;
  readonly executionId: string;
  readonly chatMessageId: string;
  readonly mainOwnedProvenanceId: string;
  readonly expectedEntityId?: string;
}

export type AgentApprovalRefusalReason =
  | "not_protected"
  | "duplicate"
  | "policy"
  | "input_unsupported"
  | "event_field_locked"
  | "event_no_change"
  | "target_unreadable"
  | "target_changed"
  | "model_version_mismatch"
  | "version_missing"
  | "request_too_large"
  | "too_many_approvals"
  | "port_failed";

export type AgentApprovalBeginResult =
  | {
      readonly kind: "approved";
      readonly interactionId: string;
      readonly grant: AgentApprovalGrant;
    }
  | { readonly kind: "rejected" | "superseded" | "timeout" | "aborted" }
  | {
      readonly kind: "refused";
      /** `unavailable` は、main が応答の時点の読みを持っていない場合。 */
      readonly reason: AgentApprovalRefusalReason | "unavailable";
    };

/**
 * 承認を開いた時と、回答待ちでなくなった時に出す。配送は保証しないので、
 * 画面は `get` で今の状態を確かめる。
 */
export interface AgentApprovalChangedEvent {
  readonly conversationId?: string;
  readonly projectId: string;
  readonly interactionId: string;
}

export interface AgentApprovalGetByInteraction {
  readonly projectId: string;
  readonly interactionId: string;
}

export interface AgentApprovalGetByCall {
  readonly projectId: string;
  readonly executionId: string;
  readonly toolCallId: string;
}

export type AgentApprovalGetRequest =
  | AgentApprovalGetByInteraction
  | AgentApprovalGetByCall;

/**
 * 回答待ちでない時の状態。`suspended` は、保存した承認は待ちのままだが
 * main に待っている相手が無い（満了・切替・終了の後）。再開の判定を
 * 通ると、同じ `interactionId` で回答待ちに戻る。
 */
export type AgentApprovalClosedState =
  | "approved"
  | "rejected"
  | "superseded"
  | "cancelled"
  | "suspended";

/**
 * `card` は回答待ちの時だけ返す。main がカードを開いた時点で、照合の値と
 * 同じ読みから作り、待ちの間は変えない。対象が変わったことは回答の時の
 * 照合で分かり、`superseded` になる。
 *
 * 閉じた状態は、main が覚えている間だけ返す。覚えていなければ（再起動や
 * 窓の再読込の後など）`unavailable`。これは通常の結果で、失敗ではない。
 */
export type AgentApprovalGetResult =
  | {
      readonly kind: "awaiting";
      readonly interactionId: string;
      readonly executionId: string;
      readonly chatMessageId: string;
      readonly toolCallId: string;
      /** 待ちが切れる時刻（ISO 8601）。 */
      readonly expiresAt: string;
      readonly card: AgentApprovalCard;
    }
  | {
      readonly kind: "closed";
      readonly interactionId: string;
      readonly state: AgentApprovalClosedState;
    }
  | { readonly kind: "unavailable" };

export interface AgentApprovalAnswerRequest {
  readonly projectId: string;
  readonly interactionId: string;
  readonly decision: ApprovalResolution;
}

/**
 * `accepted` は待ちが回答を受け取ったことだけを表す。その後の状態は
 * `get` で読む。grant は返さない。
 */
export type AgentApprovalAnswerResult = "accepted" | "unknown" | "mismatch";

/**
 * 対象や参照先。`label` は名前・題。読めない・無い場合は null、題が空の
 * 項目は空の文字列。
 */
export interface AgentApprovalRef {
  readonly id: string;
  readonly label: string | null;
}

/** 欄の名前。画面はこの語を翻訳して出す。 */
export type AgentApprovalFieldName =
  | "type"
  | "name"
  | "summary"
  | "content"
  | "aliases"
  | "parentId"
  | "title"
  | "intent"
  | "notes"
  | "loadBearing"
  | "payoffConfirmed"
  | "abandoned"
  | "sceneId"
  | "note"
  | "kind"
  | "precision"
  | "dateOrigin"
  | "primaryCodexId"
  | "locationCodexId"
  | "startTime"
  | "endTime"
  | "startMinute"
  | "endMinute"
  | "startGranularity"
  | "endGranularity"
  | "revealSceneId"
  | "participantCodexIds"
  | "sceneIds";

/** 値は切り詰めない。 */
export type AgentApprovalValue =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "flag"; readonly value: boolean }
  | { readonly kind: "texts"; readonly texts: readonly string[] }
  | { readonly kind: "refs"; readonly refs: readonly AgentApprovalRef[] };

/** `null` は値が無いこと（作成の前、削除の後、空の欄）。 */
export interface AgentApprovalFieldChange {
  readonly field: AgentApprovalFieldName;
  /** 更新欄の表示用。main が決め、未指定の欄は保護側に示す。 */
  readonly owner?: "protected" | "ai";
  readonly before: AgentApprovalValue | null;
  readonly after: AgentApprovalValue | null;
}

export interface AgentApprovalParticipant {
  readonly entry: AgentApprovalRef;
  readonly role: string | null;
}

export interface AgentApprovalParticipantAfter extends AgentApprovalParticipant {
  /** 要求に無くても残る参加者（AI の経路が残す hidden の項目）。 */
  readonly retained: boolean;
}

/**
 * 出来事の削除で一緒に消えるもの。main が全件を確かめられない場合は
 * 承認を開かないので、カードがある時は全件そろっている。
 */
export interface AgentApprovalEventRemovals {
  readonly complete: true;
  readonly participants: readonly AgentApprovalParticipant[];
  readonly scenes: readonly AgentApprovalRef[];
  readonly relations: readonly {
    readonly cause: AgentApprovalRef;
    readonly effect: AgentApprovalRef;
  }[];
}

export type AgentApprovalTreePosition =
  | { readonly kind: "first" | "last" }
  | { readonly kind: "after"; readonly sibling: AgentApprovalRef };

/** 作成予定の項目を指す参照は、`id` が予定の ID、`label` が予定の題。 */
export type AgentApprovalTreeChange =
  | {
      readonly op: "create";
      readonly tempId: string;
      readonly nodeType: string;
      readonly title: string;
      readonly synopsis: string | null;
      readonly parent: AgentApprovalRef | null;
      readonly position: AgentApprovalTreePosition;
    }
  | {
      readonly op: "move";
      readonly node: AgentApprovalRef;
      readonly fromParent: AgentApprovalRef | null;
      readonly toParent: AgentApprovalRef | null;
      readonly position: AgentApprovalTreePosition;
    }
  | {
      readonly op: "rename";
      readonly node: AgentApprovalRef;
      readonly titleBefore: string;
      readonly titleAfter: string;
    };

/**
 * 承認の対象の 14 本。画面は、知らない `layout` や `toolName` の
 * カードに承認のボタンを出さない。
 */
export type AgentApprovalCard =
  | {
      readonly layout: "fields";
      readonly toolName:
        | "create_codex_entry"
        | "update_codex_entry"
        | "create_foreshadow"
        | "update_foreshadow"
        | "create_snippet"
        | "create_event"
        | "update_event";
      /** 作成では null。 */
      readonly target: AgentApprovalRef | null;
      readonly fields: readonly AgentApprovalFieldChange[];
    }
  | {
      readonly layout: "delete";
      readonly toolName: "delete_event";
      readonly target: AgentApprovalRef;
      readonly fields: readonly AgentApprovalFieldChange[];
      readonly removals: AgentApprovalEventRemovals;
    }
  | {
      readonly layout: "scene_link";
      readonly toolName: "stamp_scene_event" | "unstamp_scene_event";
      readonly scene: AgentApprovalRef;
      readonly event: AgentApprovalRef;
      readonly linkedBefore: boolean;
      readonly kind?: "draw" | "touch" | "unclassified";
    }
  | {
      readonly layout: "event_relation";
      readonly toolName: "add_event_relation" | "remove_event_relation";
      readonly cause: AgentApprovalRef;
      readonly effect: AgentApprovalRef;
      readonly relatedBefore: boolean;
    }
  | {
      readonly layout: "participants";
      readonly toolName: "set_event_participants";
      readonly event: AgentApprovalRef;
      readonly complete: true;
      readonly before: readonly AgentApprovalParticipant[];
      readonly after: readonly AgentApprovalParticipantAfter[];
    }
  | {
      readonly layout: "tree";
      readonly toolName: "apply_ai_tree_plan";
      readonly changes: readonly AgentApprovalTreeChange[];
    };

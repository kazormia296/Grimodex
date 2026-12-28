import { AGENT_TOOL_MANIFEST } from "@/features/chat/agent/toolManifest";

export type EntryState =
  | "none" // この会話に中断の回がない
  | "live" // この起動の回が生きている。finalizing の残りを含む。main の控えが正
  | "mastraRemnant" // 前の起動の Mastra の回が残り、まだ interrupted になっていない
  | "mastraInterrupted" // Mastra の回が interrupted（破棄の起点にできる）
  | "legacyWaiting" // 旧経路の回の回収待ち
  | "legacyInterrupted" // 旧経路の回が interrupted
  | "unread" // まだ読んでいない（読み直しが要る）
  | "unreadable"; // 読んだが失敗した（状態が分からない）

export type AgentEntry =
  | "send" // 送信
  | "continue" // 続ける
  | "regenerate" // 再生成・Agent で再試行。再生成の自動再送もこれ
  | "resend" // 通常の送信の、レート制限の自動再送
  | "historyCut" // 編集して送る（履歴を消す）
  | "otherWindow"; // 別の窓からの送信

export type EntryProvider =
  | "mastra" // Mastra の対象
  | "legacyWrite" // Mastra の対象外で旧経路、書換えの道具あり
  | "legacyReadUi" // 同、道具は read/ui だけ
  | "noToolModel" // 道具の無いモデル
  | "fusion"
  | "cli";

export type RefusalKey =
  | "savingStoppedTurn"
  | "rewriteUnavailable"
  | "stateUnavailable"
  | "historyCutUnverified"
  | "previousRunUnverified"; // 仮の新しい鍵。文は足さない（1b）

export type EntryVerdict =
  | { kind: "pass"; tools: "all" | "readUi"; confirmDiscard: false }
  // 既存の破棄確認の後に開く。呼び手は破棄の後に状態を読み直して判定し直す
  | { kind: "pass"; tools: "all"; confirmDiscard: true }
  | { kind: "refuse"; reason: RefusalKey }
  | { kind: "reload" };

export interface AgentEntryInput {
  entry: AgentEntry;
  state: EntryState;
  /** "undecided" は関門（接続先を決める前） */
  provider: EntryProvider | "undecided";
  /** 実際に渡す道具の一覧。関門では null */
  tools: readonly { readonly name: string }[] | null;
}

const passAll: EntryVerdict = {
  kind: "pass",
  tools: "all",
  confirmDiscard: false,
};
const passReadUi: EntryVerdict = {
  kind: "pass",
  tools: "readUi",
  confirmDiscard: false,
};
const confirmDiscard: EntryVerdict = {
  kind: "pass",
  tools: "all",
  confirmDiscard: true,
};

export function judgeAgentEntry(input: AgentEntryInput): EntryVerdict {
  const { entry, state, provider, tools } = input;

  if (state === "unread") return { kind: "reload" };
  if (state === "live") return { kind: "refuse", reason: "savingStoppedTurn" };
  if (
    state === "legacyInterrupted" ||
    (state === "mastraInterrupted" &&
      (entry === "regenerate" || entry === "historyCut"))
  ) {
    return confirmDiscard;
  }
  if (
    entry === "historyCut" &&
    (state === "mastraRemnant" || state === "unreadable")
  ) {
    return { kind: "refuse", reason: "historyCutUnverified" };
  }

  const effectiveProvider =
    provider === "legacyReadUi" &&
    tools?.some((tool) => {
      const manifestTool = AGENT_TOOL_MANIFEST.find(
        (candidate) => candidate.name === tool.name,
      );
      return manifestTool?.effect !== "read" && manifestTool?.effect !== "ui";
    })
      ? "legacyWrite"
      : provider;

  if (
    effectiveProvider === "legacyReadUi" ||
    effectiveProvider === "noToolModel" ||
    effectiveProvider === "fusion"
  ) {
    return passReadUi;
  }
  if (state === "none" || state === "legacyWaiting") return passAll;

  if (effectiveProvider === "undecided" || effectiveProvider === "mastra") {
    return passReadUi;
  }
  return {
    kind: "refuse",
    reason:
      state === "mastraRemnant"
        ? "previousRunUnverified"
        : state === "mastraInterrupted"
          ? "rewriteUnavailable"
          : "stateUnavailable",
  };
}

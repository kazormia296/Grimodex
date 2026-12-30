import { validateAiAuditInjectedInput } from "../../shared/aiAuditEvents.js";
import {
  isMastraAgentTurnId,
  keyIssue,
  MASTRA_AGENT_TURN_MESSAGE_TEXT_UTF16_MAX,
  MASTRA_AGENT_TURN_START_COMMAND,
  plainEntries,
  type MastraAgentTurnRefusalReason,
} from "../../shared/mastraAgentTurnWire.js";
import { UI_OPERATION_TOOL_NAMES } from "../../shared/mastraUiToolDefinitions.js";
import {
  canIncludeResolvedCodexContext,
  type CodexContextInclusionReason,
} from "../../shared/readDomain/features/codex/context/codexVisibilityPolicy.js";
import type {
  MastraAgentTurnInvokeContext,
  MastraAgentTurnRoute,
} from "../mastraAgentTurnGate.js";
import type { MastraTurnProfile } from "../mastraTurnOwner.js";

export type InjectionState = "active" | "waiting" | "busy" | "unsupported";

type Refusal =
  | MastraAgentTurnRefusalReason
  | "turn-finished"
  | "waiting"
  | "already-pending";
export type InjectionResult =
  | { readonly status: "ok" }
  | { readonly status: "refused"; readonly reason: Refusal };

export interface TurnInput {
  readonly turnId: string;
  readonly inputId: string;
  readonly text: string;
}

interface InjectionOptions {
  readonly open?: boolean;
  readonly route: Pick<MastraAgentTurnRoute, "open" | "admit">;
  readonly profile: MastraTurnProfile;
  readonly owner: MastraAgentTurnInvokeContext;
  readonly turnId: string;
  readonly chatSessionId: string;
  state(): InjectionState;
  isBackground(): boolean;
}

/** Main の一回分。製品の IPC や送信ループにはまだ接続しない。 */
export function createTurnInjection(options: InjectionOptions) {
  const {
    owner,
    profile,
    route,
    turnId,
    chatSessionId: conversationId,
  } = options;
  const taken = new Set<string>();
  let pending: TurnInput | undefined;
  let finished = false;
  let lastSend = -1;

  function refusal(context: MastraAgentTurnInvokeContext): Refusal | null {
    if (options.open !== true || !route.open) return "gate-closed";
    if (profile.restricted || profile.unavailable || profile.activating)
      return "restricted";
    if (
      route.admit(MASTRA_AGENT_TURN_START_COMMAND, context) ||
      context.sender !== owner.sender ||
      context.win !== owner.win ||
      context.callerIdentity !== owner.callerIdentity
    )
      return "sender-refused";
    if (finished) return "turn-finished";
    const state = options.state();
    return state === "active" ? null : state;
  }

  return {
    inject(
      context: MastraAgentTurnInvokeContext,
      request: unknown,
    ): InjectionResult {
      const reason = refusal(context);
      if (reason) return { status: "refused", reason };
      const entries = plainEntries(request);
      const inputId = entries?.get("inputId");
      const text = entries?.get("text");
      if (
        !entries ||
        keyIssue(entries, ["turnId", "inputId", "text"], []) ||
        !isMastraAgentTurnId(turnId) ||
        entries.get("turnId") !== turnId ||
        typeof inputId !== "string" ||
        inputId.trim() !== inputId ||
        typeof text !== "string" ||
        text.length > MASTRA_AGENT_TURN_MESSAGE_TEXT_UTF16_MAX ||
        !text.trim()
      )
        return { status: "refused", reason: "invalid" };
      try {
        validateAiAuditInjectedInput({
          conversationId,
          inputId,
          turnId,
          midTurn: true,
        });
      } catch {
        return { status: "refused", reason: "invalid" };
      }
      if (taken.has(inputId)) return { status: "refused", reason: "invalid" };
      if (pending) return { status: "refused", reason: "already-pending" };
      pending = { turnId, inputId, text };
      return { status: "ok" };
    },

    /** 送信番号と最新の Phase 解決結果は Main 側のもの。空の切れ目も使い切る。 */
    takeForSend<
      T extends { contextMode: string; reason: CodexContextInclusionReason },
    >(sequence: number, codex: readonly T[]) {
      if (!Number.isSafeInteger(sequence) || sequence <= lastSend) return;
      lastSend = sequence;
      if (!pending || refusal(owner)) return;
      // 取り出した分は呼び手が管理し、回収しても待ちには戻さない。
      let unsent: TurnInput | undefined = pending;
      const { inputId, text } = pending;
      pending = undefined;
      taken.add(inputId);
      return {
        message: { role: "user" as const, content: text },
        codex: codex.filter(({ contextMode, reason }) =>
          canIncludeResolvedCodexContext(contextMode, reason),
        ),
        injected: { conversationId, inputId, turnId },
        /** sink.dispatched の成功後は送信結果が不明でも未送信にしない。 */
        markDispatched() {
          unsent = undefined;
        },
        takeUnsent() {
          const input = unsent;
          unsent = undefined;
          return input;
        },
      };
    },

    /** 通常の許可済みの道具を、提示時と呼出し時にさらに絞る。 */
    toolAllowed(name: string) {
      return (
        !options.isBackground() ||
        !UI_OPERATION_TOOL_NAMES.some((tool) => tool === name)
      );
    },

    /** 未取り出しの控えだけを返す。監査から発言を復元しない。 */
    finish() {
      finished = true;
      const unsent = pending;
      pending = undefined;
      return unsent;
    },
  };
}

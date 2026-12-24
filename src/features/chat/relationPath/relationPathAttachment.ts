import type { ChatScope } from "../chatScope";

export interface ChatRelationPathAttachment {
  readonly id: string;
  readonly entryIds: readonly string[];
  readonly shownText: string;
  readonly shownDecisions: readonly {
    readonly entryId: string;
    readonly decision: "allowed" | "hidden" | "suppress";
  }[];
  readonly target: {
    readonly workspacePath: string;
    readonly workspaceOpenRevision: number;
    readonly projectId: string;
    readonly chatScope: ChatScope;
    readonly activeSceneId: string | null;
    readonly scopeAnchorId: string | null;
    readonly sessionId: string | null;
  };
  readonly resend?: boolean;
}

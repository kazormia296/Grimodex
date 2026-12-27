export type D4SendRole = "plot_thread_propose" | "foreshadow_audit_chapter";
export type D4SendFailureKind = "refused" | "failed";
export type D4SendResult =
  | { readonly ok: true; readonly body: string }
  | { readonly ok: false; readonly kind: D4SendFailureKind };
export type D4SendPort = (request: {
  readonly instruction: string;
  readonly role: D4SendRole;
}) => Promise<D4SendResult>;
export type D4GateReason =
  | "blocked"
  | "no-scenes"
  | "over-estimate"
  | "undecided-band"
  | "invalid-input"
  | "no-workspace"
  | "recheck-failed"
  | "changed"
  | "send-refused"
  | "send-failed"
  | "truncated"
  | "invalid-response";

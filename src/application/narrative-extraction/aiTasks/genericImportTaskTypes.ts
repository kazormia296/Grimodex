import type { AiOperationAuthority } from "@/features/ai-audit/projectScope";

export interface GenericImportTaskInput<Params> {
  readonly language: "ja" | "en";
  readonly params: Params;
  /** Captured when the author pressed start; never re-read from a store. */
  readonly authority: AiOperationAuthority;
  /** Checked after the last await before dispatch: not cancelled, same project. */
  readonly canSend: () => boolean;
}

export type GenericImportReply =
  | { readonly status: "not-sent" }
  | {
      readonly status: "replied";
      readonly text: string;
      /** Role override, or null when the provider default was used. */
      readonly model: string | null;
    };

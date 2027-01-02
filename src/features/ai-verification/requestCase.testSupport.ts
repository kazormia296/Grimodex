import type { runLiveSingleShot } from "@/features/chat/agent/aiLiveHarness";

export interface RequestCase {
  file: string;
  surface: string;
  product: () => Promise<unknown>;
  live: () => Promise<Parameters<typeof runLiveSingleShot>>;
  reply?: string;
  experimentalEffort?: boolean;
}

import { digestStableJson } from "@/features/narrative-extraction/source/digest";
import type { Sha256Digest } from "@/features/narrative-extraction/source/types";
import type { ChronicleExtractionContextPlan } from "./chronicleExtractionContextPlanTypes";

/**
 * 計画の形の摘要。送信の直前に、計画が変わっていないかを照合するために使う（第 2 段）。
 * 計画は文を持たないので、摘要も文から作られない。
 */
export function digestChronicleExtractionContextPlan(
  plan: ChronicleExtractionContextPlan,
): Promise<Sha256Digest> {
  return digestStableJson(plan);
}

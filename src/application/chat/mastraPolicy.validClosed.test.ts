import { it, vi } from "vitest";
import { healthy, start, valid } from "./mastraPolicy.testSupport";

vi.mock("@/lib/mastraAgentTurn", () => ({ startMastraAgentTurn: start }));

vi.mock("./mastraAgentTurnProductGate", () => ({
  MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN: true,
}));

it("本体が閉じていても有効な方針なら要約する", () => healthy(valid, true));

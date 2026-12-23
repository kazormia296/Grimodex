import { it, vi } from "vitest";
import { healthy, start } from "./mastraPolicy.testSupport";

vi.mock("@/lib/mastraAgentTurn", () => ({ startMastraAgentTurn: start }));

vi.mock("./mastraAgentTurnProductGate", () => ({
  MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN: true,
}));

it("本体が閉じていても方針が未設定なら要約する", () => healthy(null, true));

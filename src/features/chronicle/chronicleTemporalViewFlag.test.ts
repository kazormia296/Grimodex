import { expect, it } from "vitest";
import { CHRONICLE_TEMPORAL_VIEW_ENABLED } from "./chronicleTemporalViewFlag";

it("keeps the new Chronicle view disabled by default", () => {
  expect(CHRONICLE_TEMPORAL_VIEW_ENABLED).toBe(false);
});

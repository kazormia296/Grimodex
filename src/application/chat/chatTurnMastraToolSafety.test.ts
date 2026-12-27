import { describe, expect, it } from "vitest";
import { hasUnsafeFallback } from "./chatAgentToolHandlers";

describe("Mastra-only fallback tool safety", () => {
  const unsafe = (name: string, provider = "anthropic") =>
    hasUnsafeFallback([{ name }], provider);

  it("allows only known tools without manuscript or plan writes", () => {
    expect(unsafe("search_events")).toBe(false);
    expect(unsafe("run_app_command")).toBe(false);
    expect(unsafe("create_foreshadow")).toBe(true);
    expect(unsafe("update_session_plan")).toBe(true);
    expect(unsafe("not-in-manifest")).toBe(true);
  });

  it("fails closed for CLI routes with uninspectable external MCP tools", () => {
    expect(hasUnsafeFallback([], "cli")).toBe(true);
    expect(unsafe("search_events", "cli")).toBe(true);
  });
});

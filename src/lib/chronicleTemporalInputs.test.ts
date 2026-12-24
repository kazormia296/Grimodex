import { expect, it, vi } from "vitest";
import { invoke } from "./tauri";
import { readChronicleTemporalInputs } from "./chronicleTemporalInputs";

vi.mock("./tauri", () => ({ invoke: vi.fn() }));

it("作業場と作品だけを渡し、年表の入力をそのまま返す", async () => {
  const inputs = { projectId: "p", scenes: [], events: [], calendar: null };
  vi.mocked(invoke).mockResolvedValue(inputs);
  await expect(readChronicleTemporalInputs("/w", "p")).resolves.toBe(inputs);
  expect(invoke).toHaveBeenCalledExactlyOnceWith(
    "chronicle_temporal_inputs_read",
    {
      expectedWorkspacePath: "/w",
      projectId: "p",
    },
  );
});

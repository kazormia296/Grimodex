import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN,
  openMastraAgentTurnGate,
} from "./mastraAgentTurnGate.js";

function code(file: string) {
  return readFileSync(new URL(file, import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1")
    .replace(/\s+/g, " ");
}

function flag(file: string) {
  const matches = [
    ...code(file).matchAll(
      /export const MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN = (true|false) as const;/g,
    ),
  ];
  expect(matches).toHaveLength(1);
  return matches[0]![1];
}

it("画面と本体の Mastra の製品設定は同じ値で閉じている", () => {
  const main = flag("./mastraAgentTurnGate.ts");
  expect(main).toBe("false");
  expect(flag("../../src/application/chat/mastraAgentTurnProductGate.ts")).toBe(
    main,
  );
});

it("openMastraAgentTurnGate は製品設定に従う", () => {
  for (const seam of [
    { active: false },
    { active: true, nonce: "00000000-0000-4000-8000-000000000001" },
  ] as const) {
    expect(openMastraAgentTurnGate({ seam, isPackaged: true })).toBe(
      MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN,
    );
  }
  expect(
    MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN ||
      code("./mastraAgentTurnGate.ts").includes(
        "export function openMastraAgentTurnGate(options: { readonly seam: MastraAgentTurnCiSeam; readonly isPackaged: boolean; }): boolean { return options.seam.active && options.isPackaged === false; }",
      ),
  ).toBe(true);
});

it("createMastraAgentTurnRoute は本体の判定を使う", () => {
  expect(
    MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN ||
      code("./ipc.ts").includes(
        "createMastraAgentTurnRoute({ open: mastraTurnOwner?.open ?? openMastraAgentTurnGate({ seam: parseMastraAgentTurnCiSeam(nir1LocalGenerationLaunch), isPackaged: nir1LocalGenerationLaunch.isPackaged, }),",
      ),
  ).toBe(true);
});

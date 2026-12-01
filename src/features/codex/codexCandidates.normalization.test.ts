import { describe, expect, it } from "vitest";
import fixture from "../../../policies/narrative/fixtures/identity-correction-normalization-v1.json";
import { candidateKey } from "./codexCandidates";

describe("candidateKey shared normalization fixture", () => {
  for (const testCase of fixture.cases) {
    it(testCase.id, () => {
      expect(candidateKey(testCase.input)).toBe(testCase.expected);
    });
  }
});

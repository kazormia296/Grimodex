import { expect, it, vi } from "vitest";
import { postEffectResults } from "./mastraPostEffectResults.js";

function fixture() {
  const backend = {
    savePostEffectSceneResult: vi.fn(),
    finishPostEffectFailure: vi.fn(),
    appendPostEffectSceneAudit: vi.fn(),
  };
  return { backend, results: postEffectResults(backend) };
}

it("校閲結果の引数、null と保存件数をそのまま渡す", async () => {
  const { backend, results } = fixture();
  const saved = { savedCount: 1, filtered: false };
  const parsed = { findings: [{ title: "所見" }] };
  backend.savePostEffectSceneResult.mockResolvedValue(saved);
  await results.appendPostEffectSceneAudit(
    "owner",
    "scene",
    "raw",
    "model",
    null,
  );
  expect(backend.appendPostEffectSceneAudit).toHaveBeenCalledExactlyOnceWith(
    "owner",
    "scene",
    "raw",
    "model",
    null,
  );
  await expect(
    results.savePostEffectSceneResult("owner", "scene", parsed),
  ).resolves.toBe(saved);
  expect(backend.savePostEffectSceneResult).toHaveBeenCalledExactlyOnceWith(
    "owner",
    "scene",
    parsed,
  );
  await results.finishPostEffectFailure("owner", null, "worker", "停止");
  expect(backend.finishPostEffectFailure).toHaveBeenCalledExactlyOnceWith(
    "owner",
    null,
    "worker",
    "停止",
  );
});

it("各口の拒否を再試行せず、監査失敗時は保存しない", async () => {
  const { backend, results } = fixture();
  const error = new Error("audit_rejected");
  for (const method of Object.values(backend)) method.mockRejectedValue(error);
  await expect(
    results.appendPostEffectSceneAudit("o", "s", "", null, "失敗"),
  ).rejects.toBe(error);
  expect(backend.appendPostEffectSceneAudit).toHaveBeenCalledExactlyOnceWith(
    "o",
    "s",
    "",
    null,
    "失敗",
  );
  expect(backend.savePostEffectSceneResult).not.toHaveBeenCalled();
  await expect(
    results.savePostEffectSceneResult("o", "s", { findings: [] }),
  ).rejects.toBe(error);
  await expect(
    results.finishPostEffectFailure("o", "s", "save", "失敗"),
  ).rejects.toBe(error);
  for (const method of Object.values(backend))
    expect(method).toHaveBeenCalledOnce();
});

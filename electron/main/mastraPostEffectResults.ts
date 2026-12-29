type Rows = Record<string, unknown>[];
export type SceneResult =
  | { findings: Rows }
  | { issues: Rows }
  | { violations: Rows }
  | { pairs: Rows }
  | { judgments: Rows }
  | { lenses: Rows };
export type FailureKind = "parse" | "save" | "worker";

interface NativeResults {
  savePostEffectSceneResult(
    owner: string,
    sceneKey: string,
    parsed: SceneResult,
  ): Promise<{ savedCount: number; filtered: boolean }>;
  finishPostEffectFailure(
    owner: string,
    sceneKey: string | null,
    kind: FailureKind,
    message: string,
  ): Promise<void>;
  appendPostEffectSceneAudit(
    owner: string,
    sceneKey: string,
    responseText: string,
    detectedModel: string | null,
    failureText: string | null,
  ): Promise<void>;
}

/** Main 内部専用。Native の receiver を保ち、監査と保存の判定は委ねる。 */
export function postEffectResults(backend: NativeResults): NativeResults {
  return {
    savePostEffectSceneResult: (...args) =>
      backend.savePostEffectSceneResult(...args),
    finishPostEffectFailure: (...args) =>
      backend.finishPostEffectFailure(...args),
    appendPostEffectSceneAudit: (...args) =>
      backend.appendPostEffectSceneAudit(...args),
  };
}

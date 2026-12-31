type ScenesPanelModule = typeof import("./ScenesPanel");

let loaded: ScenesPanelModule | null = null;
let pending: Promise<ScenesPanelModule | null> | null = null;

/** 読み込み済みなら同期に返す。初回の描画で読込中の表示を挟まないため。 */
export function loadedScenesPanel(): ScenesPanelModule | null {
  return loaded;
}

/** 失敗したら null を返し、次の呼び出しで読み直す。 */
export function loadScenesPanel(): Promise<ScenesPanelModule | null> {
  return (pending ??= import("./ScenesPanel").then(
    (mod) => (loaded = mod),
    () => {
      pending = null;
      return null;
    },
  ));
}

export const scenesPanelPreloader = {
  preload: () => loadScenesPanel().then(() => {}),
  isLoaded: () => loaded !== null,
};

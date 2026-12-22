// 起動時 JS の先読み一覧から、起動時に必ず読込み済みの JS を外す（A3）。
//
// vite の build は、動的 import の先読み一覧（__vitePreload の deps）に、その chunk が必要とする
// JS を並べる。entry の静的 import の閉包は起動時に必ず読まれるので、動的 import の一覧に入れても
// 追加の読込みにはならず、chunk の byte だけを増やす。この module はそれを外す。
//
// 集合は手書きの一覧ではなく、build の結果（entry chunk の静的 import の閉包）から作る。
// index.html の modulepreload（hostType "html"）は外さない。CSS は chunk ではないので閉包に入らない。

/** build の出力 1 件のうち、この module が読む項目（rollup／rolldown の OutputChunk・OutputAsset と互換）。 */
export interface StartupJsItem {
  type: "chunk" | "asset";
  fileName: string;
  isEntry?: boolean;
  imports?: string[];
  dynamicImports?: string[];
}

export type StartupJsBundle = Record<string, StartupJsItem>;

/**
 * entry chunk の静的 import を再帰でたどった閉包（entry 自身を含む）。
 * entry chunk が 1 本でなければ throw する（build を失敗させる）。
 * 動的 import（dynamicImports）と CSS（asset）は含めない。
 */
export function startupJsClosure(bundle: StartupJsBundle): Set<string> {
  const entries = Object.values(bundle).filter(
    (item) => item.type === "chunk" && item.isEntry === true,
  );
  if (entries.length !== 1) {
    throw new Error(
      `startup JS graph: entry chunk は 1 本のはず（実際 ${entries.length} 本）`,
    );
  }
  const files = new Set<string>();
  const visit = (fileName: string): void => {
    if (files.has(fileName)) return;
    files.add(fileName);
    const item = bundle[fileName];
    if (item?.type === "chunk") {
      for (const next of item.imports ?? []) visit(next);
    }
  };
  visit(entries[0].fileName);
  return files;
}

/**
 * 先読み一覧 deps から、起動時の閉包（startup）に含まれる JS を外す。閉包が未設定（null）なら throw する。
 * import 解析より前に閉包を作れていない時に、黙って外さない（fail-closed）ため。
 */
export function withoutStartupJs(
  deps: readonly string[],
  startup: ReadonlySet<string> | null,
): string[] {
  if (startup === null) {
    throw new Error("startup JS graph が import 解析より前に作られていない");
  }
  return deps.filter((dep) => !startup.has(dep));
}

/**
 * build の plugin（閉包を generateBundle で作る）と resolveDependencies（import 解析で使う）の 1 組を作る。
 * 閉包は buildStart で捨てるので、build を重ねても前の閉包は残らない。
 */
export function createStartupJsPreload() {
  let startup: Set<string> | null = null;
  return {
    graphPlugin: {
      name: "startup-js-preload-graph",
      buildStart() {
        startup = null;
      },
      generateBundle(_options: unknown, bundle: StartupJsBundle) {
        startup = startupJsClosure(bundle);
      },
    },
    resolveDependencies(
      _filename: string,
      deps: string[],
      { hostType }: { hostType: "html" | "js" },
    ): string[] {
      // index.html の modulepreload は起動時の一覧そのもの。外さない。
      if (hostType !== "js") return deps;
      return withoutStartupJs(deps, startup);
    },
  };
}

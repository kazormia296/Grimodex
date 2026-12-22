// vite.startup-js-preload.ts の試験（起動時 JS の先読み一覧から、起動時に読込み済みの JS を外す）。
import { describe, expect, it } from "vitest";
import {
  createStartupJsPreload,
  startupJsClosure,
  withoutStartupJs,
  type StartupJsBundle,
  type StartupJsItem,
} from "./vite.startup-js-preload";

const ENTRY = "assets/index-e1.js";
const VENDOR = "assets/vendor-v1.js";
const UTIL = "assets/util-u1.js";
const SHELL = "assets/shell-s1.js";
const MAP = "assets/map-m1.js";
const MAP_DEP = "assets/mapdep-d1.js";
const LAZY = "assets/lazy-l1.js";
const DYN_ONLY = "assets/dyn-only-d2.js";
const CSS = "assets/index-c1.css";

function chunk(
  fileName: string,
  extra: Partial<StartupJsItem> = {},
): StartupJsItem {
  return {
    type: "chunk",
    fileName,
    isEntry: false,
    imports: [],
    dynamicImports: [],
    ...extra,
  };
}

/**
 * entry は VENDOR と SHELL を静的に、MAP と LAZY を動的に import する。
 * LAZY の静的 import の DYN_ONLY は、entry の静的な閉包には入らない。
 */
function appBundle(): StartupJsBundle {
  const items: StartupJsItem[] = [
    chunk(ENTRY, {
      isEntry: true,
      imports: [VENDOR, SHELL],
      dynamicImports: [MAP, LAZY],
    }),
    chunk(VENDOR, { imports: [UTIL] }),
    chunk(UTIL),
    chunk(SHELL),
    chunk(MAP, { imports: [UTIL, MAP_DEP] }),
    chunk(MAP_DEP),
    chunk(LAZY, { imports: [DYN_ONLY] }),
    chunk(DYN_ONLY),
    { type: "asset", fileName: CSS },
  ];
  return Object.fromEntries(items.map((item) => [item.fileName, item]));
}

describe("startupJsClosure（entry chunk の静的 import の閉包）", () => {
  it("entry と、その静的 import の chunk だけを返す（動的 import と CSS は含めない）", () => {
    expect(startupJsClosure(appBundle())).toEqual(
      new Set([ENTRY, VENDOR, UTIL, SHELL]),
    );
  });

  it("entry chunk が 2 本なら throw する（build を失敗させる）", () => {
    const bundle = appBundle();
    bundle[MAP] = { ...bundle[MAP], isEntry: true };
    expect(() => startupJsClosure(bundle)).toThrow(
      "entry chunk は 1 本のはず（実際 2 本）",
    );
  });

  it("entry chunk が 0 本なら throw する", () => {
    const bundle = appBundle();
    bundle[ENTRY] = { ...bundle[ENTRY], isEntry: false };
    expect(() => startupJsClosure(bundle)).toThrow(
      "entry chunk は 1 本のはず（実際 0 本）",
    );
  });
});

describe("withoutStartupJs（先読み一覧から起動時の JS を外す）", () => {
  const closure = () => startupJsClosure(appBundle());

  it("静的閉包に含まれる chunk だけを外す", () => {
    expect(withoutStartupJs([VENDOR, UTIL, MAP_DEP], closure())).toEqual([
      MAP_DEP,
    ]);
  });

  it("動的 import だけで読まれる chunk は外さない", () => {
    expect(withoutStartupJs([LAZY, DYN_ONLY, MAP], closure())).toEqual([
      LAZY,
      DYN_ONLY,
      MAP,
    ]);
  });

  it("CSS は閉包に入らず、先読み一覧の CSS は残る", () => {
    expect(closure().has(CSS)).toBe(false);
    expect(withoutStartupJs([CSS, UTIL], closure())).toEqual([CSS]);
  });

  it("閉包が未設定（null）なら throw する（fail-closed）", () => {
    expect(() => withoutStartupJs([UTIL], null)).toThrow("startup JS graph");
  });
});

describe("createStartupJsPreload（plugin と resolveDependencies の 1 組）", () => {
  it("generateBundle の後、js の先読みから起動時の JS を外す", () => {
    const { graphPlugin, resolveDependencies } = createStartupJsPreload();
    graphPlugin.generateBundle({}, appBundle());
    expect(
      resolveDependencies(MAP, [VENDOR, UTIL, MAP_DEP], { hostType: "js" }),
    ).toEqual([MAP_DEP]);
  });

  it("閉包が未設定、または buildStart の後の js の先読みは throw する", () => {
    const { graphPlugin, resolveDependencies } = createStartupJsPreload();
    expect(() => resolveDependencies(MAP, [UTIL], { hostType: "js" })).toThrow(
      "startup JS graph",
    );
    graphPlugin.generateBundle({}, appBundle());
    graphPlugin.buildStart();
    expect(() => resolveDependencies(MAP, [UTIL], { hostType: "js" })).toThrow(
      "startup JS graph",
    );
  });

  it("index.html（html）の先読みは、閉包の有無にかかわらず外さない", () => {
    const { graphPlugin, resolveDependencies } = createStartupJsPreload();
    expect(
      resolveDependencies("index.html", [VENDOR, UTIL], { hostType: "html" }),
    ).toEqual([VENDOR, UTIL]);
    graphPlugin.generateBundle({}, appBundle());
    expect(
      resolveDependencies("index.html", [VENDOR, UTIL], { hostType: "html" }),
    ).toEqual([VENDOR, UTIL]);
  });

  it("entry chunk が 2 本の bundle では generateBundle が throw する", () => {
    const { graphPlugin } = createStartupJsPreload();
    const bundle = appBundle();
    bundle[MAP] = { ...bundle[MAP], isEntry: true };
    expect(() => graphPlugin.generateBundle({}, bundle)).toThrow(
      "entry chunk は 1 本のはず",
    );
  });
});

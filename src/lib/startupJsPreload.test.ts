// startupJsPreload.ts の試験（起動時 JS の先読み一覧から、起動時に読込み済みの JS を外す）。
import { describe, expect, it } from "vitest";
import {
  createStartupJsPreload,
  startupJsClosure,
  withoutStartupJs,
  type StartupJsBundle,
  type StartupJsItem,
} from "./startupJsPreload";

const ENTRY = "assets/index-e1.js";
const VENDOR = "assets/vendor-v1.js";
const UTIL = "assets/util-u1.js";
const SHELL = "assets/shell-s1.js";
const MAP = "assets/map-m1.js";
const MAP_DEP = "assets/mapdep-d1.js";
const LAZY = "assets/lazy-l1.js";
const DYN_ONLY = "assets/dyn-only-d2.js";
const CSS = "assets/index-c1.css";
const ENTRY_B = "assets/index-b1.js";
const BOOT_B = "assets/boot-b1.js";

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

function bundleOf(items: StartupJsItem[]): StartupJsBundle {
  return Object.fromEntries(items.map((item) => [item.fileName, item]));
}

/**
 * entry（1 本）は VENDOR と SHELL を静的に、MAP と LAZY を動的に import する。
 * LAZY の静的 import の DYN_ONLY は、entry の静的な閉包には入らない。
 */
function appBundle(): StartupJsBundle {
  return bundleOf([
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
  ]);
}

/**
 * entry が 2 本（A は ENTRY、B は ENTRY_B）。両方が UTIL を静的に import する。
 * VENDOR は A だけ、BOOT_B は B だけが静的に import する。MAP は A が動的に import する。
 */
function twoEntryBundle(): StartupJsBundle {
  return bundleOf([
    chunk(ENTRY, {
      isEntry: true,
      imports: [VENDOR, UTIL],
      dynamicImports: [MAP],
    }),
    chunk(ENTRY_B, { isEntry: true, imports: [UTIL, BOOT_B] }),
    chunk(VENDOR),
    chunk(UTIL),
    chunk(BOOT_B),
    chunk(MAP, { imports: [UTIL, MAP_DEP] }),
    chunk(MAP_DEP),
  ]);
}

describe("startupJsClosure（全 entry の静的閉包の共通部分）", () => {
  it("entry が 1 本なら、その静的 import の閉包（動的 import と CSS は含めない）", () => {
    expect(startupJsClosure(appBundle())).toEqual(
      new Set([ENTRY, VENDOR, UTIL, SHELL]),
    );
  });

  it("entry が 2 本なら、全 entry の閉包の共通部分だけを返す", () => {
    expect(startupJsClosure(twoEntryBundle())).toEqual(new Set([UTIL]));
  });

  it("片方の entry にしか無い JS は、共通部分に入らない", () => {
    const closure = startupJsClosure(twoEntryBundle());
    expect(closure.has(VENDOR)).toBe(false);
    expect(closure.has(BOOT_B)).toBe(false);
    expect(closure.has(ENTRY)).toBe(false);
    expect(closure.has(ENTRY_B)).toBe(false);
  });

  it("entry が 0 本なら throw する（build を失敗させる）", () => {
    const bundle = appBundle();
    bundle[ENTRY] = { ...bundle[ENTRY], isEntry: false };
    expect(() => startupJsClosure(bundle)).toThrow(
      "entry chunk は 1 本以上のはず（実際 0 本）",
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

  it("2 本の entry では共通部分だけを外し、片方だけの JS は残す", () => {
    const shared = startupJsClosure(twoEntryBundle());
    expect(withoutStartupJs([VENDOR, UTIL, BOOT_B, MAP_DEP], shared)).toEqual([
      VENDOR,
      BOOT_B,
      MAP_DEP,
    ]);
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

  it("entry が 2 本でも、共通部分（UTIL）だけを外す", () => {
    const { graphPlugin, resolveDependencies } = createStartupJsPreload();
    graphPlugin.generateBundle({}, twoEntryBundle());
    expect(
      resolveDependencies(MAP, [VENDOR, UTIL, BOOT_B, MAP_DEP], {
        hostType: "js",
      }),
    ).toEqual([VENDOR, BOOT_B, MAP_DEP]);
  });
});

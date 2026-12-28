import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  setPermissionRequestHandler,
  setPermissionCheckHandler,
  openExternal,
  appState,
} = vi.hoisted(() => ({
  setPermissionRequestHandler: vi.fn(),
  setPermissionCheckHandler: vi.fn(),
  openExternal: vi.fn(),
  appState: { isPackaged: false },
}));

vi.mock("electron", () => ({
  app: appState,
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn(),
  },
  session: {
    defaultSession: {
      setPermissionRequestHandler,
      setPermissionCheckHandler,
    },
  },
  shell: { openExternal },
}));

import {
  applySessionPermissionPolicy,
  isAllowedNavigation,
  isAllowedRendererPermission,
  isTrustedRendererUrl,
  registerSecurityHandlers,
  setExternalEgressGate,
} from "./security.js";

const savedRendererUrl = process.env.ELECTRON_RENDERER_URL;

beforeEach(() => {
  appState.isPackaged = false;
  delete process.env.ELECTRON_RENDERER_URL;
  setPermissionRequestHandler.mockClear();
  setPermissionCheckHandler.mockClear();
  openExternal.mockClear();
  setExternalEgressGate(null);
});

afterEach(() => {
  setExternalEgressGate(null);
  if (savedRendererUrl === undefined) {
    delete process.env.ELECTRON_RENDERER_URL;
  } else {
    process.env.ELECTRON_RENDERER_URL = savedRendererUrl;
  }
});

describe("isTrustedRendererUrl", () => {
  it("production の app://bundle と panel URL を許可する", () => {
    expect(isTrustedRendererUrl("app://bundle/index.html")).toBe(true);
    expect(
      isTrustedRendererUrl("app://bundle/index.html?window=panel&panel=chat"),
    ).toBe(true);
  });

  it("development は ELECTRON_RENDERER_URL と同一 origin だけを許可する", () => {
    process.env.ELECTRON_RENDERER_URL = "http://localhost:1430";
    expect(isTrustedRendererUrl("http://localhost:1430/?window=panel")).toBe(
      true,
    );
    expect(isTrustedRendererUrl("http://localhost:1431/")).toBe(false);
    expect(isTrustedRendererUrl("https://example.com/")).toBe(false);
  });

  it("外部 app host と不正 URL を拒否する", () => {
    expect(isTrustedRendererUrl("app://other/index.html")).toBe(false);
    expect(isTrustedRendererUrl("not a url")).toBe(false);
  });
});

describe("isAllowedRendererPermission", () => {
  const trusted = {
    requestingUrl: "app://bundle/index.html",
    topLevelUrl: "app://bundle/index.html",
    isMainFrame: true,
  } as const;

  it("trusted main frame の notification と clipboard write を許可する", () => {
    expect(
      isAllowedRendererPermission({
        ...trusted,
        permission: "notifications",
      }),
    ).toBe(true);
    expect(
      isAllowedRendererPermission({
        ...trusted,
        permission: "clipboard-sanitized-write",
      }),
    ).toBe(true);
  });

  it("clipboard read、未知権限、subframe を拒否する", () => {
    expect(
      isAllowedRendererPermission({
        ...trusted,
        permission: "clipboard-read",
      }),
    ).toBe(false);
    expect(
      isAllowedRendererPermission({ ...trusted, permission: "media" }),
    ).toBe(false);
    expect(
      isAllowedRendererPermission({
        ...trusted,
        permission: "clipboard-sanitized-write",
        isMainFrame: false,
      }),
    ).toBe(false);
  });

  it("requesting frame または top-level が外部 origin なら拒否する", () => {
    expect(
      isAllowedRendererPermission({
        ...trusted,
        permission: "clipboard-sanitized-write",
        requestingUrl: "https://example.com/",
      }),
    ).toBe(false);
    expect(
      isAllowedRendererPermission({
        ...trusted,
        permission: "clipboard-sanitized-write",
        topLevelUrl: "https://example.com/",
      }),
    ).toBe(false);
  });
});

describe("isAllowedNavigation", () => {
  it("production は app://bundle の同一 origin reload だけを許可する", () => {
    expect(isAllowedNavigation("app://bundle/index.html")).toBe(true);
    expect(
      isAllowedNavigation("app://bundle/index.html?window=panel&panel=chat"),
    ).toBe(true);
    expect(isAllowedNavigation("app://view/")).toBe(false);
    expect(isAllowedNavigation("app://other/index.html")).toBe(false);
    expect(isAllowedNavigation("app://bundle.evil/index.html")).toBe(false);
    expect(isAllowedNavigation("app://user:pass@bundle/index.html")).toBe(
      false,
    );
    expect(isAllowedNavigation("app://bundle/settings.html")).toBe(false);
    expect(isAllowedNavigation("https://example.com/")).toBe(false);
  });

  it("development は ELECTRON_RENDERER_URL と同一 origin だけを許可する", () => {
    process.env.ELECTRON_RENDERER_URL = "http://localhost:1430";
    expect(isAllowedNavigation("http://localhost:1430/")).toBe(true);
    expect(isAllowedNavigation("http://localhost:1430/?reload=1")).toBe(true);
    expect(isAllowedNavigation("http://localhost:1431/")).toBe(false);
    expect(isAllowedNavigation("app://bundle/index.html")).toBe(false);
  });
});

describe("will-frame-navigate", () => {
  const view = "app://view/";
  const bundle = "app://bundle/index.html";
  const external = "https://example.invalid/";
  it.each([
    [view, external, false, true],
    [view, bundle, false, true],
    [view, "app://view.evil/", false, true],
    [view, "app://view:1234/", false, true],
    [view, "app://view@bundle/", false, true],
    [view, view, false, false],
    ["about:blank", view, false, false],
    [bundle, external, false, false],
    [view, external, true, false],
    [bundle, bundle, true, false],
  ] as const)(
    "%s → %s (主枠 %s) の拒否: %s",
    (from, url, isMainFrame, deny) => {
      const app = new EventEmitter();
      const contents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler: vi.fn(),
      });
      registerSecurityHandlers(app as never);
      app.emit("web-contents-created", {}, contents);
      const preventDefault = vi.fn();
      contents.emit("will-frame-navigate", {
        frame: { url: from },
        isMainFrame,
        url,
        preventDefault,
      });
      expect(preventDefault).toHaveBeenCalledTimes(deny ? 1 : 0);
    },
  );
});

describe("applySessionPermissionPolicy", () => {
  it("request/check の両 handler を同じ policy へ接続する", () => {
    applySessionPermissionPolicy();

    expect(setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(setPermissionCheckHandler).toHaveBeenCalledTimes(1);

    const requestHandler = setPermissionRequestHandler.mock.calls[0]?.[0] as (
      webContents: { getURL(): string },
      permission: string,
      callback: (allowed: boolean) => void,
      details: { requestingUrl: string; isMainFrame: boolean },
    ) => void;
    const checkHandler = setPermissionCheckHandler.mock.calls[0]?.[0] as (
      webContents: { getURL(): string } | null,
      permission: string,
      requestingOrigin: string,
      details: { requestingUrl?: string; isMainFrame: boolean },
    ) => boolean;

    const trustedUrls = [
      "app://bundle/index.html",
      "app://bundle/index.html?window=panel&panel=chat",
    ];
    process.env.ELECTRON_RENDERER_URL = "http://localhost:1430";
    trustedUrls.push("http://localhost:1430/?window=panel");

    for (const url of trustedUrls) {
      const callback = vi.fn();
      requestHandler(
        { getURL: () => url },
        "clipboard-sanitized-write",
        callback,
        { requestingUrl: url, isMainFrame: true },
      );
      expect(callback).toHaveBeenCalledWith(true);
      expect(
        checkHandler(
          { getURL: () => url },
          "clipboard-sanitized-write",
          new URL(url).origin,
          { requestingUrl: url, isMainFrame: true },
        ),
      ).toBe(true);
    }

    expect(
      checkHandler(
        { getURL: () => "app://bundle/index.html" },
        "clipboard-read",
        "app://bundle",
        { requestingUrl: "app://bundle/index.html", isMainFrame: true },
      ),
    ).toBe(false);
  });
});

describe("external egress gate", () => {
  it("refuses shell.openExternal while profile publication is restricted", () => {
    type FakeContents = {
      on: ReturnType<typeof vi.fn>;
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
    };
    const app = { on: vi.fn() };
    setExternalEgressGate(() => {
      throw new Error("D2A_EGRESS_DENIED: external URL opening is disabled");
    });
    registerSecurityHandlers(app as never);

    const contents: FakeContents = {
      on: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    };
    const createdHandler = app.on.mock.calls.find(
      ([event]) => event === "web-contents-created",
    )?.[1] as ((event: unknown, contents: FakeContents) => void) | undefined;
    expect(createdHandler).toBeDefined();
    createdHandler?.({}, contents);
    const openHandler = contents.setWindowOpenHandler.mock.calls[0]?.[0] as
      | ((details: { url: string }) => { action: string })
      | undefined;

    expect(openHandler?.({ url: "https://example.com/" })).toEqual({
      action: "deny",
    });
    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe("packaged build は ELECTRON_RENDERER_URL を無視する（K3/2「renderer の隔離」(e)）", () => {
  const DEV_URL = "http://localhost:1430";

  it("packaged: env に dev server があっても production の app://bundle だけを許可する", () => {
    appState.isPackaged = true;
    process.env.ELECTRON_RENDERER_URL = DEV_URL;
    // will-navigate の許可
    expect(isAllowedNavigation(`${DEV_URL}/`)).toBe(false);
    expect(isAllowedNavigation(`${DEV_URL}/?reload=1`)).toBe(false);
    expect(isAllowedNavigation("app://bundle/index.html")).toBe(true);
    // trusted の判定
    expect(isTrustedRendererUrl(`${DEV_URL}/?window=panel`)).toBe(false);
    expect(isTrustedRendererUrl("app://bundle/index.html")).toBe(true);
    // permission の判定
    expect(
      isAllowedRendererPermission({
        permission: "clipboard-sanitized-write",
        requestingUrl: `${DEV_URL}/`,
        isMainFrame: true,
        topLevelUrl: `${DEV_URL}/`,
      }),
    ).toBe(false);
  });

  it("非 packaged: dev server の origin を許可する（dev と journey の起動は変えない）", () => {
    appState.isPackaged = false;
    process.env.ELECTRON_RENDERER_URL = DEV_URL;
    expect(isAllowedNavigation(`${DEV_URL}/`)).toBe(true);
    expect(isTrustedRendererUrl(`${DEV_URL}/`)).toBe(true);
  });
});

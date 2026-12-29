// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { ChatPage } from "@/../electron/shared/chatPage";
import { buildPageSummary } from "./buildPageSummary";

const page: ChatPage = {
  version: 1,
  kind: "html",
  title: "Page",
  summary: "Summary",
  html: "<p>Visible</p>",
  refs: [{ kind: "scene", id: "scene" }],
};

function summarize(html: string, names: readonly string[] = ["Hidden"]) {
  return buildPageSummary(
    { ...page, html },
    true,
    [
      {
        nodeType: "scene",
        id: "scene",
        title: "Visible",
        archivedAt: null,
        contextMode: null,
      },
    ],
    [],
    new Set(),
    names,
    "en",
  );
}

describe("buildPageSummary data URI exclusions", () => {
  it.each([
    '<p aria-label="Progress: 50%">Visible</p>',
    '<p title="Data: 2026">Visible</p><style>p::before { content: "Data: "; }</style>',
  ])("does not treat ordinary colon text as a URI: %s", (html) => {
    expect(summarize(html, ["Never hidden"])).toContain("Last page shown");
  });

  it.each([
    '<iframe srcdoc="<img src=data:text/html,Hidden>"></iframe>',
    '<meta http-equiv="refresh" content="0;url=data:text/html,Hidden">',
    '<div data-image="url(data:text/html,Hidden)"></div>',
    "<div style=\"background:url(data:text/html,<p title='Hidden'>)\"></div>",
    '<div data-image="data:text/html,Hidden"></div>',
  ])("checks embedded data URI from %s", (html) => {
    expect(summarize(html)).toBeUndefined();
  });

  it("decodes literal percent signs in raw SVG data like a browser", () => {
    expect(
      summarize(
        '<img src="data:image/svg+xml,<svg><text>Hidden%foo</text></svg>">',
      ),
    ).toBeUndefined();
  });

  it("fails closed on invalid UTF-8 in an SVG data URI", () => {
    expect(
      summarize('<img src="data:image/svg+xml,<svg><text>%FF</text></svg>">'),
    ).toBeUndefined();
  });
});

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const lpHtml = readFileSync(
  resolve(process.cwd(), "docs/lp/index.html"),
  "utf8",
);

const DOWNLOAD_URL = "https://github.com/kazormia296/Grimodex/releases/latest";
const REPOSITORY_FILES = "https://github.com/kazormia296/Grimodex/blob/master/";

const hrefs = Array.from(
  lpHtml.matchAll(/\shref="([^"]+)"/g),
  (match) => match[1],
);

describe("LP public links", () => {
  it("sends every download button to the public releases page", () => {
    const buttons = Array.from(
      lpHtml.matchAll(/<a class="btn[^"]*" href="([^"]+)"/g),
      (match) => match[1],
    );

    expect(buttons.length).toBeGreaterThan(0);
    expect(new Set(buttons)).toEqual(new Set([DOWNLOAD_URL]));
  });

  it("does not offer the retired web version or the private release repository", () => {
    expect(lpHtml).not.toContain("pages.dev");
    expect(lpHtml).not.toContain("GrimodexReleases");
  });

  it("links only to repository documents that exist", () => {
    const documents = hrefs.filter((href) => href.startsWith(REPOSITORY_FILES));

    expect(documents.length).toBeGreaterThan(0);
    for (const href of documents) {
      const file = href.slice(REPOSITORY_FILES.length);
      expect(existsSync(resolve(process.cwd(), file)), file).toBe(true);
    }
  });

  it("resolves every link inside the page", () => {
    for (const href of hrefs.filter((value) => value.startsWith("#"))) {
      expect(lpHtml, href).toContain(`id="${href.slice(1)}"`);
    }
  });
});

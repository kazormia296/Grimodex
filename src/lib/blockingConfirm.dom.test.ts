// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { isBlockingConfirmOpen } from "./blockingConfirm";

function mark(parent: HTMLElement = document.body): HTMLElement {
  const el = document.createElement("div");
  el.setAttribute("data-blocking-confirm", "data-delete");
  parent.appendChild(el);
  return el;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("isBlockingConfirmOpen", () => {
  it("is false when no confirm mark is in the document", () => {
    expect(isBlockingConfirmOpen()).toBe(false);
  });

  it("is true for a mark that is reachable", () => {
    mark();
    expect(isBlockingConfirmOpen()).toBe(true);
  });

  it("does not count a mark inside an inert ancestor (a hidden layer)", () => {
    const layer = document.createElement("section");
    layer.setAttribute("inert", "");
    document.body.appendChild(layer);
    mark(layer);
    expect(isBlockingConfirmOpen()).toBe(false);
  });

  it("does not count a mark inside a hidden ancestor", () => {
    const layer = document.createElement("section");
    layer.hidden = true;
    document.body.appendChild(layer);
    mark(layer);
    expect(isBlockingConfirmOpen()).toBe(false);
  });

  it("counts a reachable mark even when another mark sits in an inert layer", () => {
    const layer = document.createElement("section");
    layer.setAttribute("inert", "");
    document.body.appendChild(layer);
    mark(layer);
    mark();
    expect(isBlockingConfirmOpen()).toBe(true);
  });

  it("counts the mark again once the inert ancestor is released", () => {
    const layer = document.createElement("section");
    layer.setAttribute("inert", "");
    document.body.appendChild(layer);
    mark(layer);
    expect(isBlockingConfirmOpen()).toBe(false);
    layer.removeAttribute("inert");
    expect(isBlockingConfirmOpen()).toBe(true);
  });
});

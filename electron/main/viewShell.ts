import {
  CHAT_PAGE_MAX_HEIGHT,
  CHAT_PAGE_MAX_HTML,
  CHAT_PAGE_MAX_URL,
  CHAT_PAGE_REF,
} from "../shared/chatPageBridge.js";

export const VIEW_SHELL_HTML = `<!doctype html>
<html><head><style>body { margin: 0; display: flow-root }</style></head>
<body><script src="app://view/bridge-static.js"></script></body></html>`;

// 配信時に埋め込むのは共有契約の定数だけ。ページ本体は文字列に連結しない。
export const VIEW_BRIDGE_JS = String.raw`(() => {
  "use strict";
  const body = document.body;
  const links = new WeakMap();
  const send = data => window.parent.postMessage(data, "app://bundle");
  const observer = new ResizeObserver(measure);
  let lastHeight, heightChanges;

  function measure() {
    // 親の高さ変更で振動する場合も、監視は切らず次の render まで通知だけを止める。
    if (heightChanges >= 200) return;
    const style = getComputedStyle(body);
    const margins = (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
    const total = Math.max(body.scrollHeight, body.offsetHeight) + margins;
    const height = Math.min(${CHAT_PAGE_MAX_HEIGHT}, Math.max(0, Math.ceil(total)));
    if (height === lastHeight) return;
    lastHeight = height;
    heightChanges++;
    send({ type: "height", height });
  }

  function validRef(node) {
    const ref = node.getAttribute("data-gdx-ref");
    const match = ${CHAT_PAGE_REF}.exec(ref);
    return match && Number.isSafeInteger(Number(match[1])) ? ref : null;
  }

  function clean(page) {
    // form の named property や SVG の属性アニメーションで検査対象を差し替えさせない。
    const all = selector => Document.prototype.querySelectorAll.call(page, selector);
    const blocked = "meta,script,iframe,object,embed,base,link,frame,frameset," +
      "template,form,input,textarea,select,area,animate,animateMotion,animateTransform,set";
    for (const node of all(blocked)) {
      Element.prototype.remove.call(node);
    }
    for (const node of all("*")) {
      const anchor = node.localName === "a";
      if (anchor) {
        const href = node.getAttribute("href") ?? node.getAttribute("xlink:href");
        const url = href && href.length <= ${CHAT_PAGE_MAX_URL} && URL.parse(href);
        if (url && !url.username && !url.password &&
            (url.protocol === "http:" || url.protocol === "https:") && url.href.length <= ${CHAT_PAGE_MAX_URL}) {
          // 実際の href は残さず、中クリックやメニューからも枠内で移動させない。
          links.set(node, url.href);
        }
      }
      if (links.has(node) || validRef(node)) {
        node.setAttribute("role", "link");
        node.setAttribute("tabindex", "0");
      }
      for (const attr of Array.from(node.attributes)) {
        const name = attr.localName.toLowerCase();
        const value = attr.value.replace(/[\u0000-\u0020]/g, "");
        if (name.startsWith("on") || /^javascript:/i.test(value) ||
            /^(autofocus|contenteditable|srcset|ping|action|formaction|name)$/.test(name) ||
            (name === "src" && !/^(data|blob):/i.test(value)) ||
            (name === "href" && (anchor || !/^(#|data:|blob:)/i.test(value)))) {
          node.removeAttributeNode(attr);
        }
      }
    }
    // 再パースや大量の子ノードの引数展開を避ける。frameset の除去後は body がない。
    const fragment = document.createDocumentFragment();
    for (const style of all("head style")) fragment.append(style);
    const content = all("body")[0];
    while (content?.firstChild) fragment.append(content.firstChild);
    return fragment;
  }

  window.addEventListener("message", event => {
    if (event.source !== window.parent || event.origin !== "app://bundle") return;
    const data = event.data;
    if (data?.type !== "render" || typeof data.html !== "string" ||
        data.html.length > ${CHAT_PAGE_MAX_HTML} || Object.keys(data).length !== 2) return;
    const page = new DOMParser().parseFromString(data.html, "text/html");
    body.replaceChildren(clean(page));
    lastHeight = undefined;
    heightChanges = 0;
    measure();
    observer.observe(body);
  });

  function activate(event) {
    const target = event.target.closest("[data-gdx-ref],a");
    if (!target) return;
    event.preventDefault();
    const ref = validRef(target);
    if (ref) {
      send({ type: "open-ref", ref });
    } else {
      const url = links.get(target.closest("a"));
      if (url) send({ type: "open-link", url });
    }
  }
  body.addEventListener("click", activate);
  body.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.repeat) activate(event);
  });
})();`;

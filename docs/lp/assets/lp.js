// Grimodex LP。言語の切り替え、原稿用紙の組み立て、出所の絞り込み、タブ。
{
  const root = document.documentElement;
  root.classList.add("js");
  const $ = (q, el = document) => [...el.querySelectorAll(q)];

  // ---- 原稿用紙 ----
  const ROWS = 20;
  const count = { ja: { h: 0, a: 0, u: 0 }, en: { h: 0, a: 0, u: 0 } };

  /** 段落の spans を1文字ずつに分け、20字詰めの列へ並べ直す。「朱音（あかね）」はルビにする。 */
  function buildGrid(ms) {
    const cells = [];
    for (const p of $("p", ms)) {
      if (!p.textContent.trim().startsWith("「")) cells.push(null); // 会話の行は字下げしない
      for (const span of $("[data-o]", p)) {
        const o = span.dataset.o;
        const parts = span.textContent.split(/([一-龠々]+)（([ぁ-んァ-ヶー]+)）/);
        for (let i = 0; i < parts.length; i += 3) {
          for (const c of parts[i]) {
            const last = cells[cells.length - 1];
            if (/[、。]/.test(c) && cells.length % ROWS === 0 && last) last.hang = { c, o };
            else cells.push({ c, o });
          }
          if (parts[i + 1] === undefined) continue;
          [...parts[i + 1]].forEach((c, k) => cells.push({ c, o, rt: k === 0 ? [parts[i + 1].length, parts[i + 2]] : null }));
        }
      }
      while (cells.length % ROWS) cells.push(null);
    }
    const label = ms.textContent.replace(/\s+/g, "");
    ms.textContent = "";
    ms.classList.add("grid");
    ms.setAttribute("role", "img");
    ms.setAttribute("aria-label", label);
    const cols = cells.length / ROWS;
    for (let x = 0; x < cols; x++) {
      if (x === Math.floor(cols / 2)) ms.append(Object.assign(document.createElement("span"), { className: "fold" }));
      const col = document.createElement("span");
      col.className = "col";
      for (const cell of cells.slice(x * ROWS, (x + 1) * ROWS)) {
        const i = document.createElement("i");
        if (cell) {
          count.ja[cell.o]++;
          i.dataset.o = cell.o;
          i.textContent = cell.c;
          if (cell.hang) {
            count.ja[cell.hang.o]++;
            i.dataset.hang = cell.hang.c;
          }
          if (cell.rt) {
            const rt = document.createElement("rt");
            rt.textContent = cell.rt[1];
            rt.style.top = `${cell.rt[0] * 50}%`;
            i.append(rt);
          }
        }
        col.append(i);
      }
      ms.append(col);
    }
  }
  buildGrid(document.querySelector('[data-ms="ja"]'));
  for (const s of $('[data-ms="en"] [data-o]')) count.en[s.dataset.o] += [...s.textContent].length;

  const sheet = document.getElementById("sheet");
  const keys = $(".keys button");
  for (const k of keys)
    k.addEventListener("click", () => {
      const on = k.getAttribute("aria-pressed") !== "true";
      for (const b of keys) b.setAttribute("aria-pressed", String(on && b === k));
      if (on) {
        sheet.dataset.only = k.dataset.k;
        // 狭い画面では、絞り込んだ文字が見える列まで送る。
        const grid = $(".grid", sheet).find((el) => el.scrollWidth > el.clientWidth);
        const hit = grid?.querySelector(`[data-o="${k.dataset.k}"]`);
        if (hit) grid.scrollBy({ left: hit.getBoundingClientRect().right - grid.getBoundingClientRect().right, behavior: "instant" });
      } else delete sheet.dataset.only;
    });

  // ---- 言語 ----
  const META = {
    ja: {
      title: "Grimodex — 一文字ずつ、誰の言葉かを残す小説執筆エディタ",
      description: document.querySelector('meta[name="description"]').content,
    },
    en: {
      title: "Grimodex — the novel editor that knows who wrote every letter",
      description:
        "Grimodex is a desktop editor for long-form fiction. Manuscript, AI chat and story notes in one place, with every letter marked human, AI or unknown. Saved on your own machine. Windows, macOS, Linux.",
    },
  };
  function setLang(lang, save) {
    root.lang = lang;
    document.title = META[lang].title;
    document.querySelector('meta[name="description"]').content = META[lang].description;
    for (const b of $(".lang button")) b.setAttribute("aria-pressed", String(b.dataset.lang === lang));
    const c = count[lang];
    const total = c.h + c.a + c.u;
    for (const k of keys) {
      const n = c[k.dataset.k];
      const pct = Math.round((n / total) * 100);
      k.querySelector(".n").textContent = lang === "ja" ? `${n}字 ${pct}%` : `${n} (${pct}%)`;
    }
    if (!save) return;
    // 埋め込み表示などで保存や URL の書き換えができなくても、切り替え自体は続ける。
    try {
      localStorage.setItem("grimodex-lp-lang", lang);
      const url = new URL(location.href);
      url.searchParams.set("lang", lang);
      history.replaceState(null, "", url);
    } catch {}
  }
  for (const b of $(".lang button")) b.addEventListener("click", () => setLang(b.dataset.lang, true));
  setLang(root.lang === "en" ? "en" : "ja", false);

  // ---- タブ ----
  const tabs = $('[role="tab"]');
  function select(tab, focus) {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute("aria-controls")).hidden = !on;
    }
    if (focus) tab.focus();
  }
  tabs.forEach((t, i) => {
    t.addEventListener("click", () => select(t));
    t.addEventListener("keydown", (e) => {
      const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
      const to = e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : step && (i + step + tabs.length) % tabs.length;
      if (to === undefined) return;
      e.preventDefault();
      select(tabs[to], true);
    });
  });
  select(tabs[0]);

  // 狭い画面では、横に送れる画面写真を本文エディタの位置から見せる。
  const wide = document.querySelector(".wide");
  if (wide.scrollWidth > wide.clientWidth) wide.scrollLeft = 255;
}

// Interface language. The pages and scripts are written in English; this file
// shows them in another language without touching that code: it translates
// the text of the page (and the attributes people read: placeholder, title,
// aria-label, data-tooltip) when it is drawn, and keeps doing so for whatever
// the scripts add later.
//
// The dictionaries (i18n-fr.js, ...) map the English text to the translation.
// A key with {} is a pattern: each {} stands for any text, which is itself
// translated when the dictionary has it ("Export failed: {}" also translates
// the error). The translation places the parts with {} in the same order, or
// with {1}, {2} ... to reorder them.
//
// Text the user typed (account names, notes, tags) is left alone when it sits
// in an element with translate="no".
//
// Plain script in the pages (window.I18N), and a Node module for the main
// process and the tests.

(function (root) {
  const LANGUAGES = ["en", "fr"];
  const LOCALES = { en: "en-US", fr: "fr-FR" };
  const ATTRS = ["placeholder", "title", "aria-label", "data-tooltip"];
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "TEXTAREA", "CODE", "PRE"]);
  const TIERS = ["Iron", "Bronze", "Silver", "Gold", "Platinum", "Emerald", "Diamond", "Master", "Grandmaster", "Challenger"];

  // Small English words: text with them is a sentence, not a name or a number.
  const ENGLISH = /\b(?:the|to|of|and|or|is|are|was|has|have|for|with|from|by|it|its|this|that|since|not|no|on|in|at|be|your|you|can|could|will|a|an)\b/i;

  let lang = "en";
  let exact = new Map();
  let patterns = [];
  const cache = new Map();

  function dictionaries() {
    if (typeof module !== "undefined" && typeof require === "function") {
      try { return { fr: require("./i18n-fr.js") }; } catch { return {}; }
    }
    return { fr: root.I18N_FR };
  }

  function escapeRe(s) {
    return s.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/[{}]/g, (c) => "\\" + c);
  }

  function compile(dict) {
    exact = new Map();
    patterns = [];
    cache.clear();
    for (let [en, tr] of Object.entries(dict || {})) {
      if (typeof tr !== "string" || !tr) continue;
      tr = spaced(tr);
      const key = norm(en);
      if (!/\{n?\}/.test(key)) { exact.set(key, tr); continue; }
      // {} is any text, {n} a number only ("{n} accounts" must not take
      // "Your accounts").
      const holes = key.match(/\{n?\}/g);
      const parts = key.split(/\{n?\}/);
      let src = "^" + escapeRe(parts[0]);
      holes.forEach((h, i) => {
        src += (h === "{n}" ? "(-?\\d[\\d.,\\u00a0\\u202f]*)" : "([\\s\\S]+?)") + escapeRe(parts[i + 1]);
      });
      const re = new RegExp(src + "$");
      // The longest fixed piece must be in the text: a quick test before the regex.
      const lit = parts.reduce((a, b) => (b.trim().length > a.length ? b.trim() : a), "");
      patterns.push({ re, tr, lit, weight: parts.join("").length });
    }
    // The most specific pattern first: "{} LP to go" before "{} LP".
    patterns.sort((a, b) => b.weight - a.weight);
  }

  // French puts a space before ; : ! ? % and inside quotes; the line must not
  // break there.
  function spaced(s) {
    return s.replace(/ (?=[;:!?%»])/g, "\u00a0").replace(/« /g, "«\u00a0");
  }

  function norm(s) {
    return String(s).replace(/\s+/g, " ").trim();
  }

  function fill(tr, caps) {
    let i = 0;
    return tr.replace(/\{(\d*|n)\}/g, (_, n) => {
      const v = n && n !== "n" ? caps[Number(n) - 1] : caps[i++];
      return v === undefined ? "" : v;
    });
  }

  // "Gold II", "Gold II 45 LP", "GOLD": the tier names, as data in any case.
  function rankText(s) {
    const m = /^([A-Za-z]+)((?: (?:IV|I{1,3}))?)((?: [\d,.]+ LP)?)$/.exec(s);
    if (!m) return null;
    const tier = TIERS.find((t) => t.toLowerCase() === m[1].toLowerCase());
    if (!tier) return null;
    const tr = exact.get(tier);
    if (!tr) return null;
    const out = m[1] === m[1].toUpperCase() && m[1].length > 1 ? tr.toUpperCase() : tr;
    const lp = m[3].trim();
    return out + m[2] + (lp ? " " + (lookup(lp) ?? lp) : "");
  }

  // The translation of a whole text, or null when there is none.
  function lookup(text) {
    if (lang === "en") return null;
    const s = norm(text);
    if (!s || !/[A-Za-z]/.test(s)) return null;
    if (cache.has(s)) return cache.get(s);
    let out = exact.has(s) ? exact.get(s) : rankText(s);
    if (out == null) {
      for (const p of patterns) {
        if (p.lit && !s.includes(p.lit)) continue;
        const m = p.re.exec(s);
        if (!m) continue;
        const caps = m.slice(1);
        const done = caps.map((c) => lookup(c));
        // A short pattern ("Signed in {}") must not take an English sentence
        // it was not written for ("Signed in to the League client").
        if (p.weight < 14 && caps.some((c, i) => done[i] == null && ENGLISH.test(c))) continue;
        const res = fill(p.tr, caps.map((c, i) => done[i] ?? c));
        if (res === s) continue; // nothing translated: maybe a later pattern does
        out = res;
        break;
      }
    }
    if (cache.size > 5000) cache.clear();
    cache.set(s, out ?? null);
    return out ?? null;
  }

  // For scripts: the translation of `text` (with {} filled from args), or
  // the text itself.
  function t(text, ...args) {
    const s = args.length ? fill(String(text), args.map(String)) : String(text);
    return lookup(s) ?? s;
  }

  function setLanguage(l) {
    lang = LANGUAGES.includes(l) ? l : "en";
    compile(lang === "en" ? null : dictionaries()[lang]);
    if (root.document?.documentElement) root.document.documentElement.lang = lang;
  }

  // 'system' (or nothing) follows the language of Windows.
  function resolve(setting, systemLocale) {
    if (LANGUAGES.includes(setting)) return setting;
    if (setting !== "system") return "en";
    const sys = String(systemLocale || "").toLowerCase().slice(0, 2);
    return LANGUAGES.includes(sys) ? sys : "en";
  }

  // ── DOM ──────────────────────────────────────────────────────────────────
  function skipped(el) {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      if (SKIP_TAGS.has(e.tagName) || e.getAttribute("translate") === "no") return true;
    }
    return false;
  }

  function textNode(node) {
    const parent = node.parentElement;
    if (!parent || skipped(parent)) return;
    const v = node.data;
    const tr = lookup(v);
    if (tr == null || tr === norm(v)) return;
    const lead = /^\s*/.exec(v)[0];
    const trail = /\s*$/.exec(v)[0];
    // An <option> is redrawn by select-menu.js on a childList change only.
    if (parent.tagName === "OPTION") parent.textContent = tr;
    else node.data = lead + tr + trail;
  }

  function attrs(el) {
    if (skipped(el)) return;
    for (const a of ATTRS) {
      const v = el.getAttribute(a);
      if (!v) continue;
      const tr = lookup(v);
      if (tr != null && tr !== v) el.setAttribute(a, tr);
    }
  }

  function translateTree(node) {
    if (lang === "en" || !node) return;
    if (node.nodeType === 3) return textNode(node);
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return;
    if (node.nodeType === 1) {
      if (SKIP_TAGS.has(node.tagName) || node.getAttribute("translate") === "no") return;
      attrs(node);
    }
    const doc = node.ownerDocument || node;
    const walker = doc.createTreeWalker(node, 1 | 4, {
      acceptNode: (n) =>
        n.nodeType === 1 && (SKIP_TAGS.has(n.tagName) || n.getAttribute("translate") === "no") ? 2 : 1,
    });
    let n = walker.nextNode();
    const texts = [];
    while (n) {
      if (n.nodeType === 3) texts.push(n);
      else attrs(n);
      n = walker.nextNode();
    }
    texts.forEach(textNode);
  }

  let observer = null;
  function start(doc) {
    if (lang === "en" || observer || !doc) return;
    observer = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === "childList") r.addedNodes.forEach(translateTree);
        else if (r.type === "characterData") textNode(r.target);
        else if (r.type === "attributes" && r.target.nodeType === 1) attrs(r.target);
      }
    });
    const run = () => {
      translateTree(doc.body);
      if (doc.title) doc.title = t(doc.title);
      observer.observe(doc.body, {
        childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: ATTRS,
      });
    };
    if (doc.body) run();
    else doc.addEventListener("DOMContentLoaded", run, { once: true });
  }

  const api = {
    LANGUAGES,
    t,
    lookup,
    resolve,
    setLanguage,
    translateTree,
    start,
    get lang() { return lang; },
    get locale() { return LOCALES[lang] || "en-US"; },
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else {
    root.I18N = api;
    // The preload scripts pass the language chosen in Settings.
    const bridge = root.electronAPI || root.overlayAPI;
    setLanguage(bridge?.language || "en");
    start(root.document);
  }
})(typeof window !== "undefined" ? window : globalThis);

/**
 * Hipcall Webphone — content script (every website except the web phone itself)
 *
 * 1) tel: links: clicking a tel: link calls the number with Hipcall instead of
 *    the system dialer (original behaviour of this extension).
 * 2) Call icons: phone numbers on the page (tel: links and plain text) get a
 *    small Hipcall icon; clicking it calls the number. Icons are only shown on
 *    the pages allowed in popup → Settings (default: home page only, or every
 *    page with "Show icons on all sites") and are added/removed live when the
 *    setting changes.
 * 3) Content loaded later (SPA navigation, infinite scroll...) is picked up by
 *    a MutationObserver.
 *
 * The icons are never put into the site's HTML. They live in one layer of our
 * own on top of the page (a closed shadow root) and are moved next to the
 * numbers they belong to. Changing the site's HTML broke too many pages: React
 * / Vue re-renders removed the icons (or failed on the changed text), grid and
 * flex layouts put the icon in a cell of its own, far from the number, and the
 * site's CSS cut or restyled it.
 *
 * Calls are sent to the service worker as { type: 'call', call: <number> }.
 */
(() => {
  'use strict';

  // After the extension is reloaded the old instance is dead but its window
  // flag remains, so only bail out if a *live* instance exists.
  const isAlive = () => { try { return !!chrome.runtime.id; } catch (_) { return false; } };
  const prev = window.__hipcallClickToCall;
  if (prev && typeof prev.alive === 'function' && prev.alive()) return;
  window.__hipcallClickToCall = { alive: isAlive };

  if (!document.body) return;

  // The manifest keeps this script off the Hipcall desktop; the local
  // development server (unpacked builds, see js/config.js) can only be
  // recognised here.
  if (HC_CONFIG.isWebphoneUrl(location.href)) return;

  const t = (key, subs) => HC_I18N.t(key, subs);

  // Hipcall icon (icons/hipcall-icon.svg) inlined: an <img> pointing to the
  // extension can be blocked by a site's Content-Security-Policy.
  const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" aria-hidden="true" focusable="false"><path fill="#025196" transform="matrix(1.3333316,0,0,-1.3334178,672.36712,202.749)" d="m 0,0 c -170.44,46.056 -347.124,-56.008 -393.145,-226.345 l -33.533,-124.512 c -5.088,-16.202 -2.544,-33.559 6.244,-48.603 8.788,-15.043 22.433,-24.995 38.621,-29.854 l 93.43,-24.996 c 16.188,-5.091 33.532,-2.545 48.565,6.248 15.032,8.795 24.976,22.45 29.832,38.651 l 24.977,93.268 c 5.088,16.202 2.544,33.559 -6.244,48.602 -8.789,15.044 -22.433,24.995 -38.621,29.855 l -90.886,24.996 c 43.246,108.081 156.333,172.883 272.195,156.682 l -24.976,-90.722 c -5.088,-16.202 -2.544,-33.559 6.244,-48.602 8.787,-15.044 22.432,-24.996 38.62,-29.855 l 93.43,-24.996 c 16.188,-5.091 33.533,-2.546 48.565,6.248 15.032,8.795 24.976,22.451 29.832,38.651 l 24.977,93.268 c 5.088,16.202 2.544,33.559 -6.244,48.602 -8.788,15.044 -22.433,24.995 -38.621,29.855 z m -246.525,-299.941 -24.976,-93.27 -93.43,24.995 24.976,93.27 z m 328.623,112.014 -93.43,24.995 24.977,93.27 93.429,-24.995 z"/></svg>';
  const TEL_LINK = 'a[href^="tel:" i]';
  const ICON_SIZE = 18;
  const ICON_GAP = 4;

  // Text inside these elements is never scanned.
  const SKIP_SELECTOR = [
    'script', 'style', 'noscript', 'template', 'textarea', 'input', 'select',
    'option', 'button', 'code', 'pre', 'svg', 'canvas', 'iframe', 'head', 'title',
    '[contenteditable=""]', '[contenteditable="true"]', '[role="textbox"]',
    TEL_LINK
  ].join(',');

  // Account region (js/config.js) decides which national formats are detected
  // (js/phone.js). Loaded in init() and updated when the setting changes.
  let region = 'tr';
  const MIN_DIGITS_REGEX = HC_PHONE.MIN_DIGITS;

  /* ------------------------------------------------------------------ */
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */

  /** Number from a tel: href ("tel:+90%20212...;ext=1" → "+90212..."). */
  function numberFromTelHref(href) {
    let raw = String(href || '').replace(/^\s*tel:/i, '');
    try { raw = decodeURIComponent(raw); } catch (_) { /* malformed: use raw */ }
    const n = HC_PHONE.fromSelection(raw.split(/[;,?]/)[0], region);
    return n ? n.dial : '';
  }

  /** Shadow root of an element, open or closed (extensions may read both). */
  function shadowOf(el) {
    try {
      if (chrome.dom && chrome.dom.openOrClosedShadowRoot) return chrome.dom.openOrClosedShadowRoot(el) || null;
    } catch (_) { /* fall through */ }
    return el.shadowRoot || null;
  }

  /** Parent element, stepping out of a shadow root to its host. */
  function parentOf(el) {
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode();
    return root && root.host ? root.host : null;
  }

  /* ------------------------------------------------------------------ */
  /* Overlay: our own layer on top of the page                           */
  /* ------------------------------------------------------------------ */

  const OVERLAY_CSS = `
    .btn {
      position: absolute; left: 0; top: 0;
      box-sizing: border-box;
      display: flex; align-items: center; justify-content: center;
      width: ${ICON_SIZE}px; height: ${ICON_SIZE}px;
      margin: 0; padding: 0; border: 0; border-radius: 4px;
      background: rgba(255, 255, 255, .85);
      cursor: pointer;
      pointer-events: auto;
      opacity: .9;
      transition: opacity .15s ease, box-shadow .15s ease;
    }
    .btn[hidden] { display: none; }
    .btn:hover { opacity: 1; box-shadow: 0 0 0 3px rgba(11, 79, 156, .18); }
    .btn:hover > svg { transform: scale(1.15); }
    .btn:active > svg { transform: scale(.95); }
    .btn:focus-visible { outline: 2px solid #0b4f9c; outline-offset: 2px; }
    .btn > svg {
      display: block; width: 16px; height: 16px;
      pointer-events: none; transition: transform .15s ease;
    }
    .btn.sent { opacity: 1; box-shadow: 0 0 0 3px rgba(22, 163, 74, .45); }
    .btn.error { opacity: 1; box-shadow: 0 0 0 3px rgba(220, 38, 38, .45); }
    .toast {
      position: fixed; right: 16px; bottom: 16px;
      max-width: 320px; padding: 10px 14px; border-radius: 8px;
      background: #0b4f9c; color: #fff;
      font: 13px/1.4 system-ui, sans-serif;
      box-shadow: 0 4px 14px rgba(0, 0, 0, .25);
      pointer-events: none;
    }
    .toast[hidden] { display: none; }
  `;

  let host = null;     // <hipcall-c2c> on <html>, outside the site's <body>
  let shadow = null;   // closed: the page cannot reach (or click) our buttons
  let layer = null;

  function ensureHost() {
    if (!host) {
      host = document.createElement('hipcall-c2c');
      host.setAttribute('style', [
        'all:initial', 'display:block', 'position:fixed', 'left:0', 'top:0',
        'width:0', 'height:0', 'margin:0', 'padding:0', 'border:0',
        'overflow:visible', 'z-index:2147483647', 'pointer-events:none'
      ].map((d) => d + '!important').join(';'));
      shadow = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = OVERLAY_CSS;
      layer = document.createElement('div');
      shadow.append(style, layer);
    }
    // Some sites rebuild <html>'s children; put the layer back.
    if (!host.isConnected) document.documentElement.appendChild(host);
  }

  /* ------------------------------------------------------------------ */
  /* Calling                                                             */
  /* ------------------------------------------------------------------ */

  /**
   * Sends the number to the service worker.
   * @param {HTMLElement} [btn] icon button to flash green/red
   */
  function call(number, btn) {
    const flash = (cls) => {
      if (!btn) return;
      btn.classList.remove('sent', 'error');
      btn.classList.add(cls);
      setTimeout(() => btn.classList.remove(cls), 1200);
    };

    // The extension was updated/reloaded: this page still runs the old script.
    if (!isAlive()) {
      flash('error');
      showToast(t('toastReloadPage'));
      return;
    }

    try {
      chrome.runtime.sendMessage({ type: 'call', call: number }, (response) => {
        if (chrome.runtime.lastError || (response && response.ok === false)) {
          const reason = (chrome.runtime.lastError && chrome.runtime.lastError.message) ||
            (response && response.error) || '';
          console.warn('[Hipcall] call failed:', reason);
          flash('error');
          showToast(t('toastCallFailed', [reason]));
          return;
        }
        flash('sent');
        showToast(t('toastCalling', [number]));
      });
    } catch (err) {
      console.warn('[Hipcall] extension context invalidated, reload the page.', err);
      flash('error');
      showToast(t('toastReloadPage'));
    }
  }

  let toast = null;
  let toastTimer = null;
  function showToast(text) {
    ensureHost();
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'toast';
      toast.setAttribute('role', 'status');
      shadow.appendChild(toast);
    }
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 3500);
  }

  /* ------------------------------------------------------------------ */
  /* 1) tel: links → Hipcall (always on, like the original extension)    */
  /* ------------------------------------------------------------------ */

  // One delegated listener instead of one per link: also covers links added
  // later and clicks on elements *inside* a link (icon, <span>...).
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0) return;
    // Only a real click by the user. A page can fire `link.click()` or
    // dispatch a synthetic event on a tel: link; with auto-dial on, that
    // would place a call on the user's line without them knowing.
    if (!e.isTrusted) return;
    const link = e.target instanceof Element ? e.target.closest(TEL_LINK) : null;
    if (!link) return;
    const number = numberFromTelHref(link.getAttribute('href'));
    if (!number) return;
    e.preventDefault();
    call(number);
  }, true);

  /* ------------------------------------------------------------------ */
  /* 2) Call icons                                                       */
  /* ------------------------------------------------------------------ */

  /*
   * Every number found is a "target": where the number is on the page, and
   * the icon that belongs to it. The page itself is never changed.
   *   { number, range }          number in text (one text node, or split over several)
   *   { number, el }             the element shows the number (tel: link, split markup)
   *   { number, el, hidden }     the number is in an attribute or drawn with CSS
   */
  const targets = new Set();
  const textTargets = new WeakMap();    // Text → its targets (node already scanned)
  const elementTargets = new WeakMap(); // Element → its target
  const splitDone = new WeakMap();      // Element → Set of split numbers already found

  function createCallButton(number) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.dataset.number = number;
    btn.title = t('callWithHipcall', [number]);
    btn.setAttribute('aria-label', t('callWithHipcall', [number]));
    btn.innerHTML = ICON_SVG;
    btn.addEventListener('click', onCallButtonClick);
    layer.appendChild(btn);
    return btn;
  }

  function onCallButtonClick(event) {
    event.preventDefault();
    event.stopPropagation();
    // Only the user may call (the page cannot reach the button anyway: closed root).
    if (!event.isTrusted) return;
    const btn = event.currentTarget;
    const number = btn.dataset.number;
    if (number) call(number, btn);
  }

  /** What the target's position is checked against to notice it changed. */
  function signature(target) {
    if (target.range) return target.range.toString();
    const el = target.el;
    return (el.textContent || '') + '|' + ATTRS.map((a) => el.getAttribute(a) || '').join('|');
  }

  /** Ancestors that may cut the number off (overflow other than visible). */
  function clipAncestors(el) {
    const out = [];
    for (let p = parentOf(el); p && p !== document.documentElement && p !== document.body; p = parentOf(p)) {
      const s = getComputedStyle(p);
      if (s.overflowX !== 'visible' || s.overflowY !== 'visible') out.push(p);
    }
    return out;
  }

  function addTarget(target) {
    const anchor = target.el ||
      (target.range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
        ? target.range.commonAncestorContainer
        : target.range.commonAncestorContainer.parentElement);
    if (!anchor) return null;
    target.anchor = anchor;
    target.sig = signature(target);
    target.clips = clipAncestors(anchor);
    if (target.hidden) target.drawn = drawnText(anchor);
    if (target.el) elementTargets.set(target.el, target);
    targets.add(target);
    scheduleLayout();
    return target;
  }

  function removeTarget(target) {
    targets.delete(target);
    if (target.btn) target.btn.remove();
    if (target.textNode) {
      const list = (textTargets.get(target.textNode) || []).filter((x) => x !== target);
      if (list.length) textTargets.set(target.textNode, list);
      else textTargets.delete(target.textNode);
    }
    if (target.el && elementTargets.get(target.el) === target) elementTargets.delete(target.el);
    if (target.splitOwner) {
      const done = splitDone.get(target.splitOwner);
      if (done) done.delete(target.splitKey);
    }
  }

  /** Inside (or itself) an element that already has an icon. */
  function insideElementTarget(el) {
    for (let p = el; p; p = p.parentElement) if (elementTargets.has(p)) return true;
    return false;
  }

  function processTelLinks(root) {
    const links = [];
    if (root.nodeType === Node.ELEMENT_NODE) {
      if (root.matches(TEL_LINK)) links.push(root);
      links.push(...root.querySelectorAll(TEL_LINK));
    }
    for (const link of links) {
      if (elementTargets.has(link)) continue;
      const number = numberFromTelHref(link.getAttribute('href'));
      if (number) addTarget({ number, el: link });
    }
  }

  function isScannableTextNode(node) {
    const value = node.nodeValue;
    if (!value || value.length < 7 || !MIN_DIGITS_REGEX.test(value)) return false;
    const parent = node.parentElement;
    return !!parent && !parent.closest(SKIP_SELECTOR);
  }

  function collectTextNodes(root) {
    if (root.nodeType === Node.TEXT_NODE) {
      return isScannableTextNode(root) ? [root] : [];
    }
    if (root.nodeType !== Node.ELEMENT_NODE) return [];
    if (root.closest(SKIP_SELECTOR)) return [];

    const nodes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        isScannableTextNode(n) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
    });
    let current;
    while ((current = walker.nextNode())) nodes.push(current);
    return nodes;
  }

  /** A target for every phone number of a text node. */
  function processTextNode(textNode) {
    if (!textNode.isConnected || textTargets.has(textNode)) return;
    const list = [];
    for (const match of HC_PHONE.findAll(textNode.nodeValue, region)) {
      const range = document.createRange();
      range.setStart(textNode, match.index);
      range.setEnd(textNode, match.index + match.raw.length);
      const target = addTarget({ number: match.number.dial, range, textNode });
      if (target) list.push(target);
    }
    if (list.length) textTargets.set(textNode, list);
  }

  /* ---- Element-level matches ------------------------------------- */
  // Some sites (classified ads, CRMs...) make numbers hard to scrape:
  //   - split into several elements: <span>0 (532)</span><span>572 26 06</span>
  //   - kept in an attribute:        <span data-content="0532..."></span>
  //   - drawn with CSS:              span::before { content: attr(data-content) }
  // The text-node pass cannot see these, so elements are checked as a whole.

  const ATTRS = ['data-content', 'data-phone', 'data-tel', 'data-telephone', 'data-number', 'aria-label', 'title'];
  const MAX_ELEMENT_TEXT = 80;

  /** First valid phone number in a string, or null. */
  function findPhone(text) {
    const n = HC_PHONE.findFirst(text, region);
    return n ? n.dial : null;
  }

  function pseudoText(el) {
    let out = '';
    for (const pseudo of ['::before', '::after']) {
      const c = getComputedStyle(el, pseudo).content;
      if (c && c !== 'none' && c !== 'normal') out += ' ' + c.replace(/^["']|["']$/g, '');
    }
    return out;
  }

  /** Width of the text a site draws with ::before/::after, and its alignment. */
  function drawnText(el) {
    const text = pseudoText(el).trim();
    if (!text) return { width: 0, right: false };
    const style = getComputedStyle(el, '::before');
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    return {
      width: ctx.measureText(text).width,
      right: /right|end/.test(getComputedStyle(el).textAlign)
    };
  }

  /** Text of an element with its parts separated by spaces ("Cep" + "0 (532)…" → "Cep 0 (532)…"). */
  function joinedText(el) {
    const parts = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) parts.push(n.nodeValue);
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  /** Does the element hold a text node that already has a target? */
  function hasTextTarget(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) if (textTargets.has(n)) return true;
    return false;
  }

  /**
   * Number shown by an element, from its whole text, attributes or CSS.
   * @returns {{number: string, hidden: boolean}|null} hidden: the number is not
   *          in the element's text (attribute / CSS-drawn).
   */
  function elementPhone(el) {
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length <= MAX_ELEMENT_TEXT) {
      const fromText = findPhone(joinedText(el));
      if (fromText) return { number: fromText, hidden: false };
    }
    if (/\d/.test(text)) return null; // has its own digits but no number → not ours
    for (const a of ATTRS) {
      const fromAttr = findPhone(el.getAttribute(a));
      if (fromAttr) return { number: fromAttr, hidden: true };
    }
    // CSS-drawn text: only for (nearly) empty leaf elements, computed styles are costly.
    if (text.length < 3 && !el.firstElementChild) {
      const fromCss = findPhone(pseudoText(el));
      if (fromCss) return { number: fromCss, hidden: true };
    }
    return null;
  }

  function processElements(root) {
    if (!root || root.nodeType !== Node.ELEMENT_NODE) return;
    const candidates = [root, ...root.querySelectorAll('*')].filter((el) =>
      !el.closest(SKIP_SELECTOR) && !insideElementTarget(el));

    const found = new Map();
    for (const el of candidates) {
      const match = elementPhone(el);
      if (match) found.set(el, match);
    }
    // Keep the innermost element that shows the whole number.
    for (const [el, match] of found) {
      const inner = Array.from(found.keys()).some((other) => other !== el && el.contains(other));
      if (inner || !el.isConnected || insideElementTarget(el)) continue;
      // The text pass already found it (a number in a single text node).
      if (!match.hidden && hasTextTarget(el)) continue;
      addTarget({ number: match.number, el, hidden: match.hidden });
    }
  }

  /*
   * Numbers split over several text nodes inside a long line, e.g. an e-mail
   * signature "… | <span>0 </span><span>(850)</span> 885 00 00 | …": the text
   * pass sees only pieces and the element pass skips long elements. Here the
   * text of a (short enough) element is joined, and the number is the range
   * from its first to its last piece.
   */
  const MAX_SPLIT_TEXT = 600;

  function processSplitNumbers(root) {
    if (!root || root.nodeType !== Node.ELEMENT_NODE) return;
    const elements = [root, ...root.querySelectorAll('*')].filter((el) => {
      const text = el.textContent || '';
      return el.childNodes.length > 1 && text.length <= MAX_SPLIT_TEXT &&
        MIN_DIGITS_REGEX.test(text) && !el.closest(SKIP_SELECTOR) && !insideElementTarget(el);
    });
    for (const el of elements) {
      if (!el.isConnected) continue;
      const nodes = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => (n.parentElement && !n.parentElement.closest(SKIP_SELECTOR)
          ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT)
      });
      let n;
      while ((n = walker.nextNode())) nodes.push(n);
      if (nodes.length < 2) continue;

      let text = '';
      const starts = nodes.map((node) => { const at = text.length; text += node.nodeValue; return at; });
      const nodeAt = (pos) => {
        for (let i = starts.length - 1; i >= 0; i--) if (starts[i] <= pos) return i;
        return 0;
      };
      for (const m of HC_PHONE.findAll(text, region)) {
        const first = nodeAt(m.index);
        const last = nodeAt(m.index + m.raw.length - 1);
        if (first === last) continue; // inside one text node: the text pass handles it
        const range = document.createRange();
        range.setStart(nodes[first], m.index - starts[first]);
        range.setEnd(nodes[last], m.index + m.raw.length - starts[last]);
        if (range.commonAncestorContainer !== el) continue; // an inner element holds it: handled there
        const parts = nodes.slice(first, last + 1);
        if (parts.some((x) => textTargets.has(x) || insideElementTarget(x.parentElement))) continue;
        const key = `${m.index}:${m.raw}`;
        let done = splitDone.get(el);
        if (done && done.has(key)) continue;
        if (!done) splitDone.set(el, (done = new Set()));
        done.add(key);
        addTarget({ number: m.number.dial, range, splitOwner: el, splitKey: key });
      }
    }
  }

  /** Shadow roots below `root` that are not watched yet: watch and scan them. */
  function scanShadowRoots(root) {
    for (const el of [root, ...root.querySelectorAll('*')]) {
      const sr = shadowOf(el);
      if (sr && !observedRoots.has(sr)) {
        observeRoot(sr);
        for (const child of sr.children) scan(child);
      }
    }
  }

  function scan(root) {
    if (!root || !root.isConnected) return;
    if (root.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
      for (const child of root.children) scan(child);
      return;
    }
    const el = root.nodeType === Node.TEXT_NODE ? root.parentElement : root;
    processTelLinks(root);
    collectTextNodes(root).forEach(processTextNode);
    // Comments and other non-element nodes added to the page: nothing more to do.
    if (!el || el.nodeType !== Node.ELEMENT_NODE || !el.isConnected) return;
    processElements(el);
    processSplitNumbers(el);
    scanShadowRoots(el);
  }

  /* ---- Placing the icons ----------------------------------------- */

  /**
   * Where the number is on screen (viewport coordinates).
   * @returns {{rects: DOMRect[], left, right, top, bottom}|null} the line box
   *          of the number's end, which the icon is put next to.
   */
  function numberBox(target) {
    let rects;
    if (target.hidden && target.drawn.width) {
      // Drawn with CSS: the element's box, as wide as the drawn text.
      const r = target.el.getBoundingClientRect();
      const w = Math.min(target.drawn.width, r.width);
      const left = target.drawn.right ? r.right - w : r.left;
      rects = [new DOMRect(left, r.top, w, r.height)];
    } else {
      let range = target.range;
      if (!range) {
        range = document.createRange();
        range.selectNodeContents(target.el);
      }
      rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
      if (!rects.length && target.el) {
        const r = target.el.getBoundingClientRect();
        if (r.width && r.height) rects = [r];
      }
    }
    if (!rects.length) return null;
    const end = rects[rects.length - 1];
    return { rects, left: end.left, right: end.right, top: end.top, bottom: end.bottom };
  }

  /** Is `hit` (what is on top of the number) part of something that covers it? */
  function coveredBy(hit, anchor) {
    for (let el = hit, i = 0; el && i < 25; el = parentOf(el), i++) {
      // Reached an ancestor of the number: the number's own content (or a
      // transparent anti-copy layer in the same box), not something above it.
      if (el.contains(anchor)) return false;
      if (el.matches('dialog[open], [aria-modal="true"]')) return true;
      const pos = getComputedStyle(el).position;
      if (pos === 'fixed' || pos === 'sticky') return true; // popup, sticky header…
    }
    return false;
  }

  function isShown(target, box, vw, vh) {
    if (box.right <= 0 || box.left >= vw || box.bottom <= 0 || box.top >= vh) return false;
    const anchor = target.anchor;
    if (anchor.checkVisibility && !anchor.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const cx = (box.left + box.right) / 2;
    const cy = (box.top + box.bottom) / 2;
    // Scrolled out of a scrolling box / cut off by overflow:hidden.
    for (const c of target.clips) {
      const r = c.getBoundingClientRect();
      if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) return false;
    }
    // Covered by a dialog or a sticky header.
    const root = anchor.getRootNode();
    const hit = (root.elementFromPoint ? root : document).elementFromPoint(cx, cy);
    if (hit && hit !== host && !anchor.contains(hit) && !hit.contains(anchor) && coveredBy(hit, anchor)) return false;
    return true;
  }

  /**
   * Box of the first visible character after the number, or null. Used to
   * see whether the icon would cover the text that follows the number.
   */
  function textAfterBox(target) {
    const root = target.anchor.getRootNode();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    let from = 0;
    if (target.range) {
      node = target.range.endContainer;
      from = target.range.endOffset;
      if (node.nodeType !== Node.TEXT_NODE) return null;
      walker.currentNode = node;
    } else {
      // After the element: the first text node that is not inside it.
      walker.currentNode = target.el;
      while ((node = walker.nextNode()) && target.el.contains(node)) { /* skip */ }
      if (!node) return null;
    }
    for (let i = 0; node && i < 4; i++, node = walker.nextNode(), from = 0) {
      const at = node.nodeValue.slice(from).search(/\S/);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, from + at);
      range.setEnd(node, from + at + 1);
      const r = range.getBoundingClientRect();
      return r.width || r.height ? r : null;
    }
    return null;
  }

  /** Would an icon right of the number cover the text that follows it? */
  function coversText(target, box) {
    const r = textAfterBox(target);
    if (!r) return false;
    const sameLine = r.top < box.bottom && r.bottom > box.top;
    return sameLine && r.right > box.right && r.left < box.right + ICON_GAP + ICON_SIZE;
  }

  function isStale(target) {
    if (!target.anchor.isConnected) return true;
    if (target.range && (target.range.collapsed || !target.range.startContainer.isConnected)) return true;
    return signature(target) !== target.sig;
  }

  /** Puts every icon next to its number; hides those whose number is not visible. */
  function layout() {
    layoutScheduled = false;
    if (!active) return;
    if (!isAlive()) { teardown(); return; }
    ensureHost();
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;

    // Read everything first, then write: no forced re-layout per icon.
    const plan = [];
    for (const target of targets) {
      if (isStale(target)) {
        // A changed text node is scanned again as a whole: drop all its numbers.
        const same = target.textNode ? textTargets.get(target.textNode) || [target] : [target];
        same.forEach(removeTarget);
        // Changed text: look at it again. Removed: nothing to do.
        const again = target.textNode || target.splitOwner || target.el;
        if (again && again.isConnected) { pendingRoots.add(again); scheduleFlush(); }
        continue;
      }
      const box = numberBox(target);
      target.box = box;
      if (!box || !isShown(target, box, vw, vh)) { plan.push([target, null]); continue; }
      let x = box.right + ICON_GAP;
      if (x + ICON_SIZE > vw) x = box.left - ICON_GAP - ICON_SIZE; // no room on the right
      const y = (box.top + box.bottom) / 2 - ICON_SIZE / 2;
      target.icon = { x, y };
      // Text right behind the number ("call 0212 555 12 34 now"): the icon
      // would cover it, so it is shown only while the pointer is on the number.
      target.onHover = x > box.right && coversText(target, box);
      if (target.onHover && hovered !== target) { plan.push([target, null]); continue; }
      plan.push([target, { x: Math.round(x), y: Math.round(y) }]);
    }
    for (const [target, pos] of plan) {
      if (!pos) {
        if (target.btn) target.btn.hidden = true;
        continue;
      }
      if (!target.btn) target.btn = createCallButton(target.number);
      target.btn.hidden = false;
      target.btn.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
    }
  }

  /* ---- Icons shown on hover (they would cover text) --------------- */

  let hovered = null;
  let pointer = null;
  let hoverScheduled = false;

  /** The number (or its icon) under the pointer, among the hover-only ones. */
  function hoverTargetAt(x, y) {
    for (const target of targets) {
      if (!target.onHover || !target.box || !target.icon) continue;
      const inNumber = target.box.rects.some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
      const inIcon = x >= target.icon.x - ICON_GAP && x <= target.icon.x + ICON_SIZE &&
        y >= target.icon.y && y <= target.icon.y + ICON_SIZE;
      if (inNumber || inIcon) return target;
    }
    return null;
  }

  function onPointerMove(e) {
    if (!active) return;
    pointer = { x: e.clientX, y: e.clientY };
    if (hoverScheduled) return;
    hoverScheduled = true;
    requestAnimationFrame(() => {
      hoverScheduled = false;
      const now = pointer ? hoverTargetAt(pointer.x, pointer.y) : null;
      if (now !== hovered) {
        hovered = now;
        scheduleLayout();
      }
    });
  }

  let layoutScheduled = false;
  function scheduleLayout() {
    if (layoutScheduled || !active) return;
    layoutScheduled = true;
    requestAnimationFrame(layout);
  }

  /* ------------------------------------------------------------------ */
  /* 3) Dynamic content                                                  */
  /* ------------------------------------------------------------------ */

  const pendingRoots = new Set();
  let flushScheduled = false;
  const OBSERVER_OPTIONS = {
    childList: true, subtree: true, characterData: true,
    // A number revealed by setting an attribute (e.g. "show phone" buttons).
    attributes: true, attributeFilter: ATTRS
  };

  function collectMutations(mutations) {
    for (const m of mutations) {
      if (m.type === 'characterData' || m.type === 'attributes') {
        pendingRoots.add(m.target);
      } else {
        m.addedNodes.forEach((n) => { if (n !== host) pendingRoots.add(n); });
      }
    }
  }

  function scheduleFlush() {
    if (flushScheduled || pendingRoots.size === 0) return;
    flushScheduled = true;
    const run = () => {
      flushScheduled = false;
      flush();
    };
    if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 200 });
    else setTimeout(run, 200);
  }

  function flush() {
    if (!active) { pendingRoots.clear(); return; }
    // The page is never changed by us, so no need to pause the observer.
    const roots = Array.from(pendingRoots);
    pendingRoots.clear();
    roots.forEach(scan);
  }

  // New content → scan it.
  const observer = new MutationObserver((mutations) => {
    collectMutations(mutations);
    scheduleFlush();
  });
  // Anything that may move a number (class/style changes, accordions,
  // images loading…) → put the icons in place again.
  const layoutObserver = new MutationObserver(() => scheduleLayout());

  const observedRoots = new Set(); // document.body and the shadow roots in it

  function observeRoot(root) {
    if (observedRoots.has(root)) return;
    observedRoots.add(root);
    observer.observe(root, OBSERVER_OPTIONS);
    layoutObserver.observe(root, { attributes: true, childList: true, characterData: true, subtree: true });
    // Scroll events do not leave a shadow root.
    if (root !== document.body) root.addEventListener('scroll', scheduleLayout, { capture: true, passive: true });
  }

  /* ------------------------------------------------------------------ */
  /* On/off per page (popup → Settings)                                  */
  /* ------------------------------------------------------------------ */

  let active = false;
  let tick = null;

  function activate() {
    if (active) return;
    active = true;
    ensureHost();
    observeRoot(document.body);
    scan(document.body);
    // Safety net for movements nothing tells us about (CSS animations, fonts…).
    tick = setInterval(() => { if (!document.hidden) scheduleLayout(); }, 1000);
    scheduleLayout();
  }

  /** Removes all icons; the page itself was never changed. */
  function deactivate() {
    if (!active) return;
    active = false;
    clearInterval(tick);
    observer.disconnect();
    layoutObserver.disconnect();
    for (const root of observedRoots) {
      if (root !== document.body) root.removeEventListener('scroll', scheduleLayout, { capture: true });
    }
    observedRoots.clear();
    pendingRoots.clear();
    for (const target of Array.from(targets)) removeTarget(target);
    hovered = null;
  }

  /** The extension was reloaded: this (old) instance removes everything it added. */
  function teardown() {
    deactivate();
    if (host) host.remove();
  }

  document.addEventListener('scroll', scheduleLayout, { capture: true, passive: true });
  document.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
  window.addEventListener('resize', scheduleLayout, { passive: true });
  document.addEventListener('transitionend', scheduleLayout, true);
  document.addEventListener('animationend', scheduleLayout, true);

  const IS_TOP = window === window.top;
  let pageHost = location.hostname;

  /**
   * The page the user sees. Inside an iframe (CRMs, embedded panels...) the
   * site rules of the *tab* apply, so the frame asks the service worker for
   * the tab URL (a cross-origin frame cannot read window.top.location).
   */
  async function pageLocation() {
    if (IS_TOP) return location;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'tabUrl' });
      if (res && res.url) return new URL(res.url);
    } catch (_) { /* fall back to the frame's own URL */ }
    return location;
  }

  async function evaluate() {
    if (!isAlive()) return;
    const page = await pageLocation();
    pageHost = page.hostname;
    // Hipcall's own pages (portal, contacts…) keep their own call icons.
    if (HC_CONFIG.isHipcallSite(page.hostname)) { deactivate(); return; }
    const rule = await HC_SITE_RULES.getRule(page.hostname);
    if (HC_SITE_RULES.isEnabled(rule, page.pathname)) activate();
    else deactivate();
  }

  /** Re-creates all icons (language or region changed). */
  function refresh() {
    if (active) { deactivate(); activate(); }
  }

  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'sync') return;
    if ('language' in changes) {
      // Re-create the icons so their tooltips use the new language.
      await HC_I18N.init();
      refresh();
    }
    if ('region' in changes) {
      // Other national number formats → detect again.
      region = (await HC_CONFIG.getSettings()).region;
      refresh();
    }
    if (HC_SITE_RULES.hostKey(pageHost) in changes || HC_SITE_RULES.EVERYWHERE_KEY in changes) evaluate();
  });

  // SPA navigation: the service worker sends PAGE_RENDERED on history changes.
  let lastPath = location.pathname;
  const onNavigate = () => {
    // Frames cannot see the tab's path change, so they always re-check.
    if (IS_TOP && location.pathname === lastPath) return;
    lastPath = location.pathname;
    evaluate();
  };
  /* ---- Right-click menu: remember the number under the cursor ---- */
  let contextNumber = null;

  // Only small elements count as "the thing that was right-clicked": climbing
  // into a big container would pick some other number on the page.
  const CONTEXT_MAX_TEXT = 40;

  /** Number shown by the right-clicked element or its immediate parents. */
  function numberAt(target) {
    let el = target instanceof Element ? target : target && target.parentElement;
    if (!el) return null;
    const link = el.closest(TEL_LINK);
    if (link) return numberFromTelHref(link.getAttribute('href'));
    const wa = el.closest('a[href*="wa.me/"], a[href*="whatsapp.com/send"], a[href^="whatsapp:"], a[href^="sms:" i], a[href^="callto:" i]');
    if (wa) {
      let href = wa.getAttribute('href') || '';
      try { href = decodeURIComponent(href); } catch (_) { /* keep as is */ }
      const m = href.match(/(?:wa\.me\/|phone=|sms:|callto:)\s*\+?([\d\s().\-]{7,})/i);
      if (m) {
        const raw = /^(sms|callto):/i.test(href) ? m[1] : '+' + m[1].replace(/\D/g, '');
        const n = HC_PHONE.fromSelection(raw, region);
        if (n) return n.dial;
      }
    }
    // Typed into a form field, or the alt text of a number shown as an image.
    if (el.matches('input, textarea')) return findPhone(el.value) || null;
    if (el.matches('img, [role="img"]')) {
      return findPhone(el.getAttribute('alt')) || findPhone(el.getAttribute('title')) ||
        findPhone(el.getAttribute('aria-label')) || null;
    }

    for (let depth = 0; el && depth < 3; depth++, el = el.parentElement) {
      if (el === document.body || el === document.documentElement) break;
      if ((el.textContent || '').trim().length > CONTEXT_MAX_TEXT) break;
      const match = elementPhone(el);
      if (match) return match.number;
      // e.g. right-click beside a CSS-drawn number inside the same small box
      for (const child of el.querySelectorAll(ATTRS.map((a) => `[${a}]`).join(','))) {
        const inner = elementPhone(child);
        if (inner) return inner.number;
      }
    }
    return null;
  }

  /** Number of an icon, or of a found number, under a point. */
  function targetNumberAt(x, y) {
    if (shadow) {
      const hit = shadow.elementFromPoint(x, y);
      const btn = hit && hit.closest ? hit.closest('.btn') : null;
      if (btn) return btn.dataset.number;
    }
    for (const target of targets) {
      const box = target.anchor.isConnected ? numberBox(target) : null;
      if (box && box.rects.some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) {
        return target.number;
      }
    }
    return null;
  }

  /** Elements under a point, top to bottom, including inside open shadow roots. */
  function elementsAt(x, y) {
    const out = [];
    const visit = (root) => {
      for (const el of root.elementsFromPoint(x, y)) {
        if (out.includes(el)) continue;
        out.push(el);
        if (el.shadowRoot && el.shadowRoot !== root) visit(el.shadowRoot);
      }
    };
    try { visit(document); } catch (_) { /* ignore */ }
    return out;
  }

  /**
   * Number under the cursor. Not only the event target: sites often put a
   * transparent layer over phone numbers (anti-copy) or block selection, so
   * every element under the cursor is checked, topmost first.
   */
  function numberAtPoint(e) {
    const found = targetNumberAt(e.clientX, e.clientY);
    if (found) return found;
    const candidates = [e.target, ...(e.composedPath ? e.composedPath().slice(0, 3) : []),
      ...elementsAt(e.clientX, e.clientY).slice(0, 12)];
    for (const el of candidates) {
      if (!(el instanceof Element) || el === host || el === document.body || el === document.documentElement) continue;
      const n = numberAt(el);
      if (n) return n;
    }
    return null;
  }

  // Captured as early as possible: some sites stop the "contextmenu" event,
  // but rarely the right-button "pointerdown"/"mousedown" before it.
  const rememberContext = (e) => {
    if (e.type !== 'contextmenu' && e.button !== 2) return;
    try { contextNumber = numberAtPoint(e); } catch (_) { contextNumber = null; }
  };
  for (const type of ['pointerdown', 'mousedown', 'contextmenu']) {
    window.addEventListener(type, rememberContext, true);
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!request) return false;
    if (request.type === 'pageRendered') onNavigate();
    if (request.type === 'contextNumber') sendResponse({ number: contextNumber });
    return false;
  });
  window.addEventListener('popstate', onNavigate);

  Promise.all([
    HC_I18N.init(),
    HC_CONFIG.getSettings().then((settings) => { region = settings.region; })
  ]).catch(() => {}).finally(evaluate);
})();

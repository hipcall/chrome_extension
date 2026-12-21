/**
 * New-version notice and in-extension update (service worker + popup).
 *
 * Remote version
 *   HC_CONFIG.VERSION_CHECK_URL (js/config.js) points to a small JSON file:
 *
 *     { "version": "2.4.0" }
 *
 *   Only "version" is read (other fields are ignored). It is the version that
 *   is live in the Chrome Web Store. Empty URL = the check is off: no request,
 *   no error, no console output.
 *   The service worker reads it at most every CHECK_EVERY_MS (chrome.alarms +
 *   chrome.storage.local cache), never when the popup opens. Network errors,
 *   timeouts and invalid JSON fail silently (retried after RETRY_MS).
 *
 * Downloaded update
 *   chrome.runtime.onUpdateAvailable: Chrome has already downloaded a newer
 *   version. It is kept in storage; it is applied when the user presses
 *   "Update" (chrome.runtime.reload()) or, as before, by itself once no
 *   extension page (popup) is open.
 *
 * "Update" button (update())
 *   1. Update downloaded            → chrome.runtime.reload()
 *   2. requestUpdateCheck():
 *      update_available → wait for onUpdateAvailable, then reload
 *      no_update        → "not in the store yet"
 *      throttled/error  → fallback: chrome://extensions/?id=<id> or restart Chrome
 *
 * Local test (unpacked only; ignored in the store build, which has update_url):
 *   service worker console (chrome://extensions → "service worker"):
 *     hcVersionTest('9.9.9')                      newer version, Update → store check
 *     hcVersionTest('9.9.9', 'throttled')         Update → fallback (throttled)
 *     hcVersionTest('9.9.9', 'no_update')         Update → "not in the store yet"
 *     hcVersionTest('9.9.9', 'update_available')  Update → "downloading…", then reload
 *     hcVersionTest('9.9.9', 'ready')             already downloaded, Update → reload
 *     hcVersionTest()                             back to normal
 *
 * Store item: loeoapeffpblcmdicchlekiajcbfmpnm (reference only; chrome.runtime.id is used).
 */
const HC_VERSION = (() => {
  const STATE_KEY = 'versionInfo';      // { remote, checkedAt, failedAt }
  const READY_KEY = 'updateReady';      // { version, at } from onUpdateAvailable
  const WANTED_KEY = 'updateWanted';    // user pressed Update; reload as soon as it lands
  const MOCK_KEY = 'versionMock';       // local test only (see above)
  const CHECK_ALARM = 'hc-version-check';
  const APPLY_ALARM = 'hc-apply-update';
  const CHECK_EVERY_MS = 8 * 60 * 60 * 1000;   // 8 h
  const RETRY_MS = 60 * 60 * 1000;             // 1 h after a failed request
  const TIMEOUT_MS = 8000;

  /* ---- SemVer-style comparison (Chrome versions: 1-4 numbers) ---- */

  /** '2.10.0' → { nums: [2, 10, 0, 0], pre: '' }; invalid → null. */
  function parse(v) {
    const m = String(v == null ? '' : v).trim()
      .match(/^v?(\d{1,9})(?:\.(\d{1,9}))?(?:\.(\d{1,9}))?(?:\.(\d{1,9}))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
    if (!m) return null;
    return { nums: [m[1], m[2], m[3], m[4]].map((n) => Number(n || 0)), pre: m[5] || '' };
  }

  /** -1 / 0 / 1; invalid versions count as lowest. 2.10.0 > 2.9.0, 2.4.0 > 2.4.0-beta.2. */
  function compare(a, b) {
    const x = parse(a);
    const y = parse(b);
    if (!x || !y) return x ? 1 : y ? -1 : 0;
    for (let i = 0; i < 4; i++) {
      if (x.nums[i] !== y.nums[i]) return x.nums[i] > y.nums[i] ? 1 : -1;
    }
    if (x.pre === y.pre) return 0;
    if (!x.pre) return 1;              // release > pre-release
    if (!y.pre) return -1;
    const pa = x.pre.split('.');
    const pb = y.pre.split('.');
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      if (pa[i] === undefined) return -1;
      if (pb[i] === undefined) return 1;
      const na = /^\d+$/.test(pa[i]);
      const nb = /^\d+$/.test(pb[i]);
      if (na && nb && Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) > Number(pb[i]) ? 1 : -1;
      if (na !== nb) return na ? -1 : 1;
      if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
    }
    return 0;
  }

  const isNewer = (remote, local) => !!parse(remote) && compare(remote, local) > 0;
  const installed = () => chrome.runtime.getManifest().version;
  // Store builds get "update_url" in their manifest; unpacked (local) builds do not.
  const isUnpacked = () => !('update_url' in chrome.runtime.getManifest());

  const get = (keys) => chrome.storage.local.get(keys).catch(() => ({}));
  const set = (obj) => chrome.storage.local.set(obj).catch(() => {});

  async function mock() {
    if (!isUnpacked()) return null;
    const { [MOCK_KEY]: m } = await get(MOCK_KEY);
    return m && parse(m.remote) ? m : null;
  }

  /* ---- remote JSON ---- */

  /** Reads the remote version when the cache is old (or force). Never throws. */
  async function check({ force = false } = {}) {
    try {
      if (await mock()) return;
      const url = (typeof HC_CONFIG === 'object' && HC_CONFIG.VERSION_CHECK_URL) || '';
      if (!/^https:\/\//i.test(url)) return;            // not configured yet: off
      const { [STATE_KEY]: st = {} } = await get(STATE_KEY);
      const now = Date.now();
      if (!force) {
        if (st.checkedAt && now - st.checkedAt < CHECK_EVERY_MS) return;
        if (st.failedAt && now - st.failedAt < RETRY_MS) return;
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
      let remote = null;
      try {
        const res = await fetch(url, { cache: 'no-store', credentials: 'omit', signal: ctrl.signal });
        if (res.ok) {
          const body = await res.json();
          if (body && typeof body.version === 'string' && parse(body.version)) remote = body.version.trim();
        }
      } finally {
        clearTimeout(timer);
      }
      if (remote) await set({ [STATE_KEY]: { remote, checkedAt: now } });
      else await set({ [STATE_KEY]: { ...st, failedAt: now } });
    } catch (e) {
      await set({ [STATE_KEY]: { ...((await get(STATE_KEY))[STATE_KEY] || {}), failedAt: Date.now() } });
    }
  }

  /** What the popup shows. */
  async function status() {
    const local = installed();
    const m = await mock();
    const { [STATE_KEY]: st = {}, [READY_KEY]: ready = null } = await get([STATE_KEY, READY_KEY]);
    const remote = m ? m.remote : st.remote;
    const readyVersion = m && m.check === 'ready' ? m.remote
      : ready && isNewer(ready.version, local) ? ready.version : null;
    const latest = readyVersion || (isNewer(remote, local) ? remote : null);
    return { installed: local, latest, ready: !!readyVersion, test: !!m };
  }

  /* ---- applying the update ---- */

  function reloadSoon() {
    setTimeout(() => chrome.runtime.reload(), 400);   // let the popup get its answer first
  }

  async function requestCheck() {
    const m = await mock();
    if (m && m.check) {
      if (m.check === 'error') throw new Error('test error');
      if (m.check === 'update_available') {
        // Simulate the download landing a few seconds later.
        setTimeout(() => onUpdateAvailable({ version: m.remote }), 4000);
      }
      return { status: m.check, version: m.remote };
    }
    if (isUnpacked()) throw new Error('unpacked extension: no store update');
    return chrome.runtime.requestUpdateCheck();
  }

  /** "Update" button. Result: reloading | downloading | no_update | throttled | error. */
  async function update() {
    const st = await status();
    if (st.ready) {
      reloadSoon();
      return { result: 'reloading', version: st.latest };
    }
    try {
      const r = await requestCheck();
      const s = r && r.status;
      if (s === 'update_available') {
        await set({ [WANTED_KEY]: Date.now() });
        return { result: 'downloading', version: r.version || st.latest };
      }
      if (s === 'no_update') return { result: 'no_update' };
      if (s === 'throttled') return { result: 'throttled' };
      return { result: 'error' };
    } catch (e) {
      return { result: 'error' };
    }
  }

  /** Extension pages (popup, tabs) open right now? Then do not reload under the user. */
  async function pagesOpen() {
    try {
      if (!chrome.runtime.getContexts) return false;
      const ctx = await chrome.runtime.getContexts({ contextTypes: ['POPUP', 'TAB'] });
      return ctx.length > 0;
    } catch (e) {
      return false;
    }
  }

  /** chrome.alarms needs the "alarms" permission; without it (e.g. an old manifest) the check runs on start only. */
  const alarms = () => (typeof chrome !== 'undefined' && chrome.alarms) || null;

  async function onUpdateAvailable(details) {
    const version = details && details.version;
    await set({ [READY_KEY]: { version, at: Date.now() } });
    const { [WANTED_KEY]: wanted } = await get(WANTED_KEY);
    if (wanted && Date.now() - wanted < 10 * 60 * 1000) {
      reloadSoon();
      return;
    }
    // Not asked for: apply it once nothing of ours is open (as Chrome does by itself).
    if (alarms()) alarms().create(APPLY_ALARM, { delayInMinutes: 1 });
  }

  async function onAlarm(alarm) {
    if (alarm.name === CHECK_ALARM) return check();
    if (alarm.name === APPLY_ALARM) {
      const st = await status();
      if (!st.ready || st.test) return;
      if (await pagesOpen()) alarms().create(APPLY_ALARM, { delayInMinutes: 5 });
      else chrome.runtime.reload();
    }
  }

  /** Service worker start: clean up after an update, schedule the check. */
  async function start() {
    const { [READY_KEY]: ready } = await get(READY_KEY);
    if (ready && !isNewer(ready.version, installed())) {
      await chrome.storage.local.remove([READY_KEY, WANTED_KEY]).catch(() => {});
    }
    if (!alarms()) { check(); return; }
    const alarm = await alarms().get(CHECK_ALARM).catch(() => null);
    if (!alarm) alarms().create(CHECK_ALARM, { delayInMinutes: 1, periodInMinutes: CHECK_EVERY_MS / 60000 });
  }

  /** Local test helper (service worker console). */
  async function test(remote, check) {
    if (!isUnpacked()) return 'Only in the unpacked (local) extension.';
    if (!remote) {
      await chrome.storage.local.remove([MOCK_KEY, READY_KEY, WANTED_KEY]);
      return 'Test version removed.';
    }
    if (!parse(remote)) return 'Invalid version: ' + remote;
    await set({ [MOCK_KEY]: { remote: String(remote), check: check || '' } });
    return `Test: installed ${installed()}, new ${remote}${check ? ', update check → ' + check : ''}. Open the popup → Settings.`;
  }

  return {
    parse, compare, isNewer, check, status, update, start, onUpdateAvailable, onAlarm, test,
    KEYS: { STATE_KEY, READY_KEY, MOCK_KEY }
  };
})();

if (typeof self !== 'undefined') self.HC_VERSION = HC_VERSION;

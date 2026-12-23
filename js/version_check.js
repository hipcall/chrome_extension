/**
 * "New version" notice (service worker + popup). No remote JSON, no polling:
 * only Chrome's own update events.
 *
 * - chrome.runtime.onUpdateAvailable (service worker): Chrome has downloaded a
 *   newer version from the Chrome Web Store. It is remembered in
 *   chrome.storage.local (UPDATE_KEY); nothing is reloaded automatically.
 * - Settings show the notice while such an update is waiting; a click runs
 *   chrome.runtime.reload(), which installs it.
 * - Nobody stays on the old version: one minute later (chrome.alarms) the
 *   update is installed by itself if no popup / extension page is open; while
 *   one is open it is retried every few minutes (the notice stays visible).
 * - chrome.runtime.onInstalled (install / update) and a popup that finds the
 *   remembered version already installed clear the record, so the notice
 *   never stays after Chrome applied the update by itself (e.g. on restart).
 *
 * Local test (DevTools console of the popup or the service worker):
 *   chrome.storage.local.set({ updateReady: { available: true, version: '9.9.9' } })
 *   chrome.storage.local.remove('updateReady')
 * (Only the storage record is set: the automatic install is not triggered, so
 * the notice stays for the screenshot.)
 */
const HC_VERSION = (() => {
  const UPDATE_KEY = 'updateReady';   // { available: true, version }
  const APPLY_ALARM = 'hc-apply-update';
  const FIRST_TRY_MIN = 1;            // install by itself 1 min after the download …
  const RETRY_MIN = 5;                // … or later, once no popup is open
  const alarms = () => (typeof chrome !== 'undefined' && chrome.alarms) || null;

  const installed = () => chrome.runtime.getManifest().version;

  /** onUpdateAvailable: remember the downloaded version, install it by itself soon. */
  async function remember(details) {
    await chrome.storage.local.set({
      [UPDATE_KEY]: { available: true, version: String((details && details.version) || '') }
    }).catch(() => {});
    if (alarms()) alarms().create(APPLY_ALARM, { delayInMinutes: FIRST_TRY_MIN });
  }

  /** Popup or another extension page open? Then do not restart under the user. */
  async function pagesOpen() {
    try {
      if (!chrome.runtime.getContexts) return false;
      return (await chrome.runtime.getContexts({ contextTypes: ['POPUP', 'TAB'] })).length > 0;
    } catch (e) {
      return false;
    }
  }

  /** Alarm: install the waiting update now, or try again later if a popup is open. */
  async function onAlarm(alarm) {
    if (!alarm || alarm.name !== APPLY_ALARM) return;
    if (!(await pending())) return;
    if (await pagesOpen()) alarms().create(APPLY_ALARM, { delayInMinutes: RETRY_MIN });
    else apply();
  }

  /** onInstalled (install / update): the waiting update is gone. */
  async function clear() {
    await chrome.storage.local.remove(UPDATE_KEY).catch(() => {});
    if (alarms()) alarms().clear(APPLY_ALARM).catch(() => {});
  }

  /** Is an update waiting? Clears a record of the version that is already installed. */
  async function pending() {
    const { [UPDATE_KEY]: rec } = await chrome.storage.local.get(UPDATE_KEY).catch(() => ({}));
    if (!rec || !rec.available) return false;
    if (rec.version && rec.version === installed()) {
      await clear();
      return false;
    }
    return true;
  }

  /** Install the waiting update (the extension restarts). Returns false if it could not. */
  function apply() {
    try {
      chrome.runtime.reload();
      return true;
    } catch (e) {
      return false;
    }
  }

  return { UPDATE_KEY, APPLY_ALARM, remember, clear, pending, apply, onAlarm };
})();

if (typeof self !== 'undefined') self.HC_VERSION = HC_VERSION;

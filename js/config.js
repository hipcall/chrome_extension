/**
 * Shared configuration (service worker, content scripts and popup).
 *
 * One extension for every Hipcall region. The account region (Türkiye, EU, UK,
 * US) decides which web phone is opened: Türkiye → hipcall.com.tr, the rest →
 * hipcall.com. It is guessed from the browser language on first install and
 * can be changed in the popup settings.
 */
// eslint-disable-next-line no-var
var HC_CONFIG = (() => {
  'use strict';

  // Web phone servers. Türkiye accounts live on hipcall.com.tr, every other
  // region on hipcall.com — the user only picks a region, the server follows.
  const SERVERS = {
    tr: {
      webphoneUrl: 'https://desktop.hipcall.com.tr/calls',
      apiBase: 'https://use.hipcall.com.tr',
      // Pages that ARE the web phone (the desktop). use.hipcall.com(.tr) is the
      // CRM / API host, never the web phone.
      patterns: ['*://desktop.hipcall.com.tr/*']
    },
    global: {
      webphoneUrl: 'https://desktop.hipcall.com/calls',
      apiBase: 'https://use.hipcall.com',
      patterns: ['*://desktop.hipcall.com/*']
    }
  };

  // Account regions, same as the Hipcall apps' "Account region" picker.
  const REGIONS = {
    tr: { id: 'tr', server: 'tr', nameKey: 'regionTR' },
    eu: { id: 'eu', server: 'global', nameKey: 'regionEU' },
    uk: { id: 'uk', server: 'global', nameKey: 'regionUK' },
    us: { id: 'us', server: 'global', nameKey: 'regionUS' }
  };
  const REGION_ORDER = ['tr', 'eu', 'uk', 'us'];

  // Loaded unpacked (chrome://extensions → Load unpacked): a Web Store install
  // always has update_url in its manifest. Only then is the desktop web app
  // run locally (`flutter run -d web-server --web-port=19823`, see the desktop
  // repo's DEVELOPMENT.md) offered, so it can never reach a published build.
  const IS_DEV = !('update_url' in chrome.runtime.getManifest());
  // The port the desktop's OAuth app accepts for local runs.
  const LOCAL_PORT = '19823';
  if (IS_DEV) {
    SERVERS.local = {
      webphoneUrl: `http://localhost:${LOCAL_PORT}/calls`,
      // Match patterns cannot name a port; any localhost page counts.
      patterns: ['*://localhost/*']
    };
    REGIONS.local = { id: 'local', server: 'local', nameKey: 'regionLocal' };
    REGION_ORDER.push('local');
  }

  /**
   * OAuth 2.1 sign-in (authorization code + PKCE, public client: no secret).
   * Endpoints come from GET /.well-known/oauth-authorization-server.
   *
   * Redirect: https://<extension-id>.chromiumapp.org/<server>/ (tr or global),
   * from chrome.identity.getRedirectURL(); it must be registered for the client
   * in Hipcall. Only this extension can receive that address.
   * Public clients (PKCE, no client secret). Never put a client secret in the
   * extension.
   * The client ids are not kept in the repository: they come from
   * js/oauth_clients.js (git-ignored), which scripts/package.sh writes from
   * the HC_OAUTH_CLIENT_TR / HC_OAUTH_CLIENT_GLOBAL GitHub secrets. For
   * development copy js/oauth_clients.example.js to js/oauth_clients.js.
   * No id for a server = sign-in not available there.
   */
  const LOADED_CLIENTS = (typeof HC_OAUTH_CLIENTS === 'object' && HC_OAUTH_CLIENTS) || {};
  const clientId = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{8,200}$/.test(v) ? v : null);
  const OAUTH = {
    scope: 'profile email offline_access contacts:read contacts:write',
    clients: {
      tr: clientId(LOADED_CLIENTS.tr),         // use.hipcall.com.tr
      global: clientId(LOADED_CLIENTS.global)  // use.hipcall.com
    }
  };

  const ALL_PATTERNS = Object.values(SERVERS).flatMap((s) => s.patterns);

  // Browser languages mapped to the EU region on first install.
  const EU_LANGS = ['bg', 'cs', 'da', 'de', 'el', 'es', 'et', 'fi', 'fr', 'ga', 'hr', 'hu', 'it',
    'lt', 'lv', 'mt', 'nl', 'pl', 'pt', 'ro', 'sk', 'sl', 'sv'];

  /** Size of the web phone popup window (same as the original extension). */
  const POPUP_WINDOW = { width: 400, height: 780 };

  const DEFAULTS = {
    region: null,   // resolved on first run by defaultRegion()
    autoDial: true,  // press the call button after the number is entered
    iconsEverywhere: false, // call icons on every page of every site (otherwise: only the pages turned on per site)
    language: 'auto' // 'auto' (browser language, English fallback) or a code from HC_I18N.SUPPORTED
  };

  /** First-install guess from the browser language; the user can change it. */
  function defaultRegion() {
    const lang = (chrome.i18n.getUILanguage() || '').toLowerCase();
    if (lang.startsWith('tr')) return 'tr';
    if (lang === 'en-gb') return 'uk';
    if (EU_LANGS.includes(lang.split('-')[0])) return 'eu';
    return 'us';
  }

  async function getSettings() {
    const stored = await chrome.storage.sync.get(['region', 'autoDial', 'iconsEverywhere', 'language']);
    const settings = { ...DEFAULTS, ...stored };
    if (!REGIONS[settings.region]) settings.region = defaultRegion();
    return settings;
  }

  async function setSettings(patch) {
    await chrome.storage.sync.set(patch);
  }

  /** Region with its server details merged in: { id, server, nameKey, webphoneUrl, patterns }. */
  function region(id) {
    const r = REGIONS[id] || REGIONS[defaultRegion()];
    return { ...r, ...SERVERS[r.server] };
  }

  /** Does the URL match a match pattern like '*://desktop.hipcall.com.tr/*'? */
  function matchesPattern(url, pattern) {
    const m = pattern.match(/^\*:\/\/([^/]+)(\/.*)$/);
    if (!m) return false;
    const path = m[2].replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    try {
      const u = new URL(url);
      return /^https?:$/.test(u.protocol) && u.hostname === m[1] && new RegExp(`^${path}$`).test(u.pathname);
    } catch (_) {
      return false;
    }
  }

  /** Is the URL a Hipcall web phone page (any region, or the given region)? */
  function isWebphoneUrl(url, region) {
    if (!(region ? region.patterns : ALL_PATTERNS).some((p) => matchesPattern(url, p))) return false;
    // The local pattern covers every localhost port; only the desktop's
    // development port is the desktop.
    try {
      const u = new URL(url);
      if (u.hostname === 'localhost') return u.port === LOCAL_PORT;
    } catch (_) {
      return false;
    }
    return true;
  }

  /**
   * Hipcall's own sites (use.hipcall.com.tr portal, use.hipcall.com, …) have
   * their own call buttons: the extension never adds its icons there, whatever
   * the site settings say.
   */
  function isHipcallSite(hostname) {
    return /(^|\.)hipcall\.com(\.tr)?$/i.test(String(hostname || ''));
  }

  /**
   * New-version notice (js/version_check.js): HTTPS address of a JSON file
   * with the version that is live in the Chrome Web Store, e.g.
   *   { "version": "2.4.0" }
   * Empty = the check is off (no request, no notice).
   * TODO: put the real address here once Hipcall publishes it. host_permissions
   * already allow every https site; if they are ever narrowed, add this
   * address's domain to "host_permissions" in manifest.json.
   */
  const VERSION_CHECK_URL = '';

  return { REGIONS, REGION_ORDER, SERVERS, OAUTH, ALL_PATTERNS, POPUP_WINDOW, IS_DEV, VERSION_CHECK_URL, defaultRegion, getSettings, setSettings, region, isWebphoneUrl, isHipcallSite };
})();

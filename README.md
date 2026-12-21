# Hipcall Webphone — Chrome extension

One extension for every Hipcall account region — **Türkiye** (hipcall.com.tr), **European Union**, **United Kingdom** and **United States** (hipcall.com) — in English, German, Spanish, French, Italian, Dutch and Turkish.

## Features

- **Web phone window** — opens the Hipcall web phone in a separate popup window (popup → *Open web phone*) and warns when it is closed (no incoming calls while closed).
- **Click to call** — clicking a `tel:` link or a call icon calls the number through the **Hipcall desktop** (desktop.hipcall.com(.tr) as a browser tab or installed app). If the desktop is not open, the web phone is opened in the extension's popup window; if the number cannot be handed over, a notification says so. Only real clicks count: a page cannot trigger a call by scripting a click.
- **Right-click → Call with Hipcall** — select any number on a page (also ones the scan does not detect) and call it from the context menu.
- **Local number formats per region** — besides international numbers (+/00), each account region detects its national format: Türkiye `0532 123 45 67`, UK `020 7946 0958`, US `(212) 555-0123` (`js/phone.js`). EU regions detect international numbers only.
- **Works inside iframes** — call icons also appear in embedded frames (CRMs, panels); the site rules of the tab apply.
- **Call icons** — phone numbers on web pages (links and plain text) get a Hipcall icon; one click calls the number. Per site you choose where icons appear: only selected pages (default: none; or turn on "Show icons on all sites") or all pages except excluded ones (`/blog/*` patterns supported).
- **Discover** — the popup scans the current page as soon as it opens (header, footer, menus, hidden elements, `tel:`/`mailto:`/WhatsApp links, schema.org data, Cloudflare-protected e-mails) Only the open page is scanned. Call or copy any result.
- **Account region** — Türkiye, EU, UK or US, like the Hipcall apps. Guessed from the browser language on install and changeable in *Settings*; the web phone server (hipcall.com.tr / hipcall.com) follows the region automatically.
- **Language** — Automatic (browser language, English if it is not supported), Deutsch, English, Español, Français, Italiano, Nederlands or Türkçe, selectable in *Settings* (`_locales/<code>`, loaded by `js/i18n.js`).
- **Auto-dial** — optionally press the call button automatically after the number is entered.
- **No icons on Hipcall's own sites** — use.hipcall.com(.tr), hipcall.com(.tr): their pages have their own call buttons, so the extension never adds icons there (whatever the site rules say).

### Hipcall account (OAuth 2.1 + PKCE)

- **Sign in with Hipcall** — *Settings* (gear icon) → *Hipcall account*. Authorization code flow with PKCE (S256) for a public client: **no client secret in the extension**. Scopes: `profile email offline_access contacts:read contacts:write`. Tokens are kept only in memory (`chrome.storage.session`, trusted contexts only): never written to disk, never visible to websites or content scripts, refreshed automatically, and gone when the browser closes (the user signs in again). The `client_id` is public by design — it is part of the sign-in URL; security rests on the registered `redirect_uri` and PKCE. Client ids are not in the repository: `scripts/package.sh` writes `js/oauth_clients.js` (git-ignored) from the GitHub Actions secrets `HC_OAUTH_CLIENT_TR` and `HC_OAUTH_CLIENT_GLOBAL` (*Settings → Secrets and variables → Actions → Secrets*; kept out of the repository and masked in logs, though the ids still end up in the published ZIP). For local development copy `js/oauth_clients.example.js` to `js/oauth_clients.js` and fill in the ids. Without the file the extension works, but Hipcall sign-in is hidden. Never put a client secret in the extension.
- **Find** (Discover tab) — looks the page's phone numbers, e-mails and website up in Hipcall (`/api/v3/lookup/by_phone`, `/lookup/by_email`, company search by domain) and lists the matching contacts and companies, with why they matched.
- **Add as a company** — when nothing is found, opens the Hipcall portal's *new company* page (`/portal/contact-center/companies/new/` on use.hipcall.com.tr or use.hipcall.com, by account region). An in-extension form prefilled from the page also exists (`ADD_COMPANY_IN_PORTAL = false` in the popup turns it back on).
- **LinkedIn** — profile pages show the person, current company and *Contact info*, and whether the person and the company are in Hipcall. (A company-page view also exists, switched off for now: `LINKEDIN_COMPANY_VIEW`.)
- **Activities** tab — your latest Hipcall activities (`/api/v3/me/activities`).

## How a call reaches the web phone

```
content_script.js / popup / menu ──{type:'call'}──▶ service_worker.js ──{type:'dialLink'}──▶ hipcall_bridge.js
                                                                                                  │
                     desktop web app ◀── window.postMessage({type:'hipcall:link', path:'/dial?number=…', call}) ──┘
                                     ──▶ {type:'hipcall:link-ack', id, ok}
```

The desktop web app accepts links (hipcall/hq#5397): `/dial?number=%2B90…` as a URL puts the number on
the dialpad, and the same path sent as a `hipcall:link` message from the page's own origin does it without
reloading the page, so an active call is never dropped. `call: true` (the *Auto-dial* setting) asks the desktop
to place the call. The desktop marks support with `<html data-hipcall-links="1">`; an older desktop tab gets a
"reload the Hipcall tab" notification.

- **Desktop open** (tab, installed app or the extension's window): the link goes in as a message.
Full walkthrough with code references on both sides: [docs/APP_LINKS.md](docs/APP_LINKS.md).

- **Nothing open**: auto-dial off → the window opens on `/dial?number=…` (survives sign-in); auto-dial on →
  the window opens on the dialer and the call request goes in as a message once the app is ready.

## Security & privacy

- No data leaves the browser except to the Hipcall web phone the user calls through; no analytics, no third-party requests.
- No `debugger` permission: numbers reach the desktop through its link API, never as simulated input.
- Calls start only from a real user action (`isTrusted` click, context menu, popup). A page cannot place a call by scripting a click on a `tel:` link or an icon.
- Numbers are sanitized (digits, leading `+`, `*`/`#`, 3–16 digits) before they reach the web phone, and again by the desktop.
- Page text is inserted with `textContent` only; the contact-page scan fetches plain same-origin pages and skips links that could change state (logout, delete, unsubscribe...).

## Files

| File | Purpose |
|---|---|
| `manifest.json` | MV3 manifest, permissions, localized name/description |
| `service_worker.js` | Web phone window, click-to-call: hands `/dial` links to the desktop |
| `js/oauth_clients.js` | OAuth client ids (generated, git-ignored; see `js/oauth_clients.example.js`) |
| `js/config.js` | Account regions → web phone / API servers, OAuth client, user settings |
| `js/version_check.js` | New-version notice and the Update button (service worker + popup) |
| `js/auth.js` | Sign-in with Hipcall (OAuth 2.1 + PKCE), tokens, authenticated API calls |
| `js/crm.js` | Find, LinkedIn lookup, add company, custom fields, activities |
| `js/phone.js` | Phone number detection and normalization per region (shared by content script and popup) |
| `js/i18n.js` | Translations with a user-selectable language |
| `js/content_script.js` | `tel:` link handling and call icons on websites |
| `js/site_rules.js` | Per-site icon rules (shared by content script and popup) |
| `js/hipcall_bridge.js` | Runs in the desktop tab; posts the link to the app and waits for its ack |
| `src/browser_action/*` | Toolbar popup: Discover (numbers/e-mails, Find, LinkedIn), Activities, settings sheet, add-company form |
| `_locales/{de,en,es,fr,it,nl,tr}/messages.json` | Translations — add a folder, an `<option>` in the popup and the code in `HC_I18N.SUPPORTED` to add a language |
| `scripts/*.sh`, `.github/workflows/release.yml` | Packaging and release (see *Release*) |
| `icons/hipcall-*.svg`, `fonts/` | Brand assets from the [Hipcall brand guide](https://www.hipcall.com/brand-guide/); fonts are OFL-1.1 (licenses in `fonts/`) |

## Development

1. `chrome://extensions` → enable *Developer mode* → *Load unpacked* → select this folder.
2. After changing files click *Reload* on the extension and refresh open pages.
3. Web phone URLs per region are in `js/config.js`. Unpacked builds also offer **Local development** in
   *Settings → Account region*: the desktop web app run with
   `fvm flutter run -d web-server --web-port=19823` (desktop repo, DEVELOPMENT.md). Web Store installs never show it.
4. OAuth: sign-in uses `chrome.identity.launchWebAuthFlow`. The redirect address is `https://<extension-id>.chromiumapp.org/tr` (use.hipcall.com.tr) or `/global` (use.hipcall.com); it must be registered for the client. `manifest.json` carries the Web Store item's public `key`, so an unpacked build gets the same id (`loeoapeffpblcmdicchlekiajcbfmpnm`) and the registered addresses work while developing; `scripts/package.sh` removes `key` from the release ZIP. Remove the Web Store copy while testing — two extensions cannot share an id.
5. `scripts/package.sh` checks the JSON files and builds `dist/hipcall-webphone-<version>.zip` (needs `jq`).

### New-version notice

`HC_CONFIG.VERSION_CHECK_URL` (`js/config.js`) is the address of a JSON file with the version that is live in the Chrome Web Store: `{ "version": "2.4.0" }`. Empty (as now) = off: no request, no notice. The service worker reads it at most every 8 hours (`chrome.alarms`, cached in `chrome.storage.local`); errors, timeouts and invalid JSON are silent. When it is newer than the installed version, or Chrome already downloaded an update (`chrome.runtime.onUpdateAvailable`), *Settings* shows a notice with an **Update** button (reload / `requestUpdateCheck()` / fallback to `chrome://extensions/?id=…`).

Local test (unpacked only), in the service worker console (`chrome://extensions` → *service worker*):

```js
hcVersionTest('9.9.9')                      // newer version → notice
hcVersionTest('9.9.9', 'throttled')         // Update → fallback (also 'no_update', 'update_available', 'ready', 'error')
hcVersionTest()                             // back to normal
```

## Release

```
git checkout main && git pull
scripts/release.sh
```

The script asks for the next version (patch/minor/major), writes it to `manifest.json`, commits, tags
`vX.Y.Z` and pushes. The tag starts [`.github/workflows/release.yml`](.github/workflows/release.yml):

1. **build** — checks that the tag matches `manifest.json`, builds the ZIP and creates a GitHub release with it.
2. **publish** — waits for approval of the `chrome-web-store` environment (Actions → the run → *Review deployments*),
   then uploads the ZIP to the Chrome Web Store and submits it for review (`scripts/publish-cws.sh`, Chrome Web Store API v2).
   Google's review usually takes from a few hours to a few days; the status is in the developer dashboard.

The publish job signs in to Google with GitHub OIDC (Workload Identity Federation), so no key or token is stored in GitHub.
It is skipped until the setup below is done; until then, upload the ZIP from the GitHub release in the dashboard by hand.

### One-time setup

1. **Google Cloud** — in [Cloud Shell](https://shell.cloud.google.com), as a user who can create service accounts in the project, upload `scripts/setup-google.sh` and run
   `bash setup-google.sh <gcp-project-id>`. It enables the Chrome Web Store API and creates a service account and a
   workload identity provider that only accepts `v*` tags of this repository running in the `chrome-web-store` environment.
2. **Chrome Web Store** — [developer dashboard](https://chrome.google.com/webstore/devconsole) → *Account*: add the service account e-mail printed by the script (one per publisher). Note the publisher ID and the item ID (32 letters, item → *Package*).
3. **GitHub** — *Settings → Environments*: create `chrome-web-store`, add required reviewers and allow only tags `v*`.
   *Settings → Secrets and variables → Actions → Variables*: `CWS_WIF_PROVIDER`, `CWS_SERVICE_ACCOUNT` (printed by the script), `CWS_PUBLISHER_ID`, `CWS_ITEM_ID`.

To check the credentials without uploading, run `CWS_DRY_RUN=1 scripts/publish-cws.sh <zip>` with a `CWS_ACCESS_TOKEN`.

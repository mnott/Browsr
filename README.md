# Browsr — browser control for agents

Browsr lets any MCP-capable client (Claude Code or anything else that speaks
MCP) drive the user's **real running Chrome** — the one with their logged-in
sessions, cookies and extensions. It lists tabs, snapshots a page's DOM as an
accessibility tree, clicks, types, reads text, evaluates JavaScript,
screenshots and reads console output.

- Real Chrome, no `--remote-debugging-port`, nothing headless, no Playwright
- No debugger attachment — no "started debugging this browser" banner
- Provider independent — plain stdio MCP, no coupling to any one vendor
- The browser-domain sibling of [Clickr](https://www.npmjs.com/package/@tekmidian/clickr)
  (screen/native): **anything in a web page → Browsr; screen and native apps → Clickr**

```
MCP client ─stdio─ browsr MCP server ─ws://127.0.0.1:8757─ native host ─native messaging─ extension ─tabs+scripting─ Chrome
```

## Quick install

Requires node ≥ 22 (the MCP server uses the global WebSocket client).

Install a release (the npm registry is no longer updated):

```sh
npm i -g https://github.com/mnott/Browsr/releases/latest/download/browsr.tgz
```

Update: `pai update --package @tekmidian/browsr`. The npm registry is no longer updated; releases come from GitHub.

Or from a checkout:

```sh
git clone <this repo> && cd browsr
npm install
npm run build

# 1. Load the extension: chrome://extensions → Developer mode → Load unpacked
#    → select the extension/ folder → copy its 32-char ID
# 2. Register host manifest + MCP server:
node dist/cli.js install --extension-id <the-32-char-id>
# 3. Restart Chrome (native host manifests are read only at startup —
#    reloading the extension is NOT enough), then restart Claude Code
```

Full walkthrough and troubleshooting: [docs/browsr.md](docs/browsr.md).

## Tools

| Tool | What it does |
|------|--------------|
| `browsr_version` | Version + build of the running extension and its wire commands |
| `tabs_list` | List tabs: id, title, url, active |
| `tab_open {url, active?}` | Open a tab |
| `tab_select {tab}` | Bring a tab to the front |
| `tab_close {tab}` | Close a tab |
| `dom_snapshot {tab}` | A11y-tree YAML of the page, with `[ref=sN]` ids |
| `dom_click {tab, ref}` | Click an element (scrolls into view first) |
| `dom_scroll {tab, ref?}` | Scroll a ref into view (or the page to the bottom) without clicking |
| `extension_reload {}` | Reload the extension (new build without chrome://extensions) |
| `dom_type {tab, ref, text, mode?}` | Focus an element and type into it; `mode: "replace"` overwrites |
| `dom_select_option {tab, ref, value?/label?/index?}` | Pick an option in a native `<select>` (its ref or any option ref) |
| `dom_set_checked {tab, ref, checked}` | Set a checkbox/radio state (clicks only when it differs) |
| `dom_press {tab, key, ref?}` | Press a key (Enter falls back to `form.requestSubmit`) |
| `page_text {tab}` | Read `document.body.innerText` |
| `eval_js {tab, code}` | Evaluate JavaScript (awaits promises) |
| `tab_screenshot {tab}` | PNG screenshot of the visible tab, base64 |
| `console_logs {tab}` | Console output captured since the last snapshot |

Take a `dom_snapshot` before clicking or typing: refs (`s1, s2, …`) are
assigned per snapshot in DOM order and stay valid until the next snapshot or
navigation. Browsing actuation is Browsr's job — there is no control gate in
v1; the operator asking you to browse is the authorization.

## CLI

```
browsr install --extension-id <id>   write the Chrome native-host manifest,
                                     register the MCP server, print next steps
browsr uninstall                     remove both registrations
browsr status                        show what is registered and where
```

Configuration: `BROWSR_PORT` overrides the bridge port (default 8757),
`BROWSR_LOG` overrides the host log (default `/tmp/browsr.log`).

## Rolodex LinkedIn scripts (`scripts/`)

Slow, read-only helpers over the bridge. They use only `open_tab`, `page_text`, `dom_snapshot`, `dom_attr`,
`dom_images` and `close_tab`: no clicks, no typing, no profile actions. Env `BROWSR_DIST` points at the
directory with `bridge-client.js` (default `dist/`).

- `rolodex-photos.mjs` — adds profile photos to cards that have `linkedin:` and no `photo:`
  (`ROLODEX_VAULT`, optional `ROLODEX_DIR`, `PRIORITY_FILE`, `RETRY_NO_PHOTO=1`, `--dry-run`).
- `linkedin-people.mjs <people-search-url> | --tab <id>` — opens the search (inactive tab, closed afterwards)
  or reads an open tab, waits about 9 s and prints a JSON array of
  `{name, url, degree, headline, location, mutuals, thumb}`.
- `rolodex-enrich.mjs [--dry-run] [card.md ...]` — for cards without `linkedin:` (all with `created` >= `SINCE`,
  or the named cards) searches name + company, links only an unambiguous match
  (`bun src/cli.ts linkedin set` in `ROLODEX_DIR`), then fetches the photo like `rolodex-photos.mjs`.
  Env: `ROLODEX_VAULT` and `ROLODEX_DIR` (required), `BROWSR_DIST`, `SINCE=YYYY-MM-DD`.
  `--dry-run` lists candidates and never touches the bridge.
- `linkedin-parse.mjs` — pure parsing and matching helpers; `npm run selfcheck:linkedin` runs the offline checks.

STOP guard: on login wall, security check, restriction or rate-limit text the run stops at once.
Pacing: one profile per 30-45 s (photos script 20-40 s); bridge-down waits 90 s. Logs go to
`<vault>/_sources/linkedin-experience/_enrich.log` and `_photos.log`, slugs only, no names.

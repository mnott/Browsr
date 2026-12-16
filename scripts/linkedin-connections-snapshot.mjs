// Headline snapshot of all 1st-degree connections (change signal without profile visits). LinkedIn's data export no longer
// carries Company/Position (since 2026-12), so the connections list page (name + headline + "Connected on") is read instead:
// one tab, last profile link scrolled into view repeatedly (infinite list; bridge ops: open_tab, page_text, snapshot, dom_attr, scroll, close_tab; click only if a "Show more results" button exists).
// Output: <vault>/_sources/linkedin-export/Headlines-YYYY-MM-DD.csv (local date), Connections.csv shape (Position = headline, Company/Email empty).
// Log: <vault>/_sources/linkedin-experience/_snapshot.log (loads, rows, stop reason).
// Budget choice: takeBudget() is the PROFILE-visit daily cap (default 100, 2-3 min pacing). ~1800 connections need up to 80 loads on a
// single already-open page; charging those against the profile cap would starve profile visits, so loads are NOT taken from it. They are
// bounded by SNAPSHOT_MAX_LOADS (alias MAX_LOADS, default 80) and paced with paceDelayMs on a snapshot config:
// SNAPSHOT_PACE_MIN_S / SNAPSHOT_PACE_MAX_S (default 6 / 14 s; same jittered helper, shorter window since no new page is opened).
// Usage: ROLODEX_VAULT=<vault> [BROWSR_DIST=<dir>] node linkedin-connections-snapshot.mjs [--dry-run]
// Exit: 0 ok, 2 usage, 3 signed out, 4 locked, 5 guard text / error.
import { writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { connect, SIGNED_OUT_EXIT } from "./linkedin-people.mjs";
import { paceConfig, paceDelayMs, acquireLock, localDate } from "./linkedin-pace.mjs";
import { PAGES, guardCheck, profileLinks, slugOf, parseConnectionRows, connectionsCsv, nextStep } from "./linkedin-whatsnew-parse.mjs";

const VAULT = process.env.ROLODEX_VAULT;
if (!VAULT) { console.error("set ROLODEX_VAULT"); process.exit(2); }
const DRY = process.argv.includes("--dry-run");
const MAX_LOADS = Number(process.env.SNAPSHOT_MAX_LOADS ?? process.env.MAX_LOADS ?? 80);
if (!Number.isInteger(MAX_LOADS) || MAX_LOADS < 0) { console.error("SNAPSHOT_MAX_LOADS must be a non-negative integer"); process.exit(2); }
const cfg = { ...paceConfig(process.env), minS: Number(process.env.SNAPSHOT_PACE_MIN_S ?? 6), maxS: Number(process.env.SNAPSHOT_PACE_MAX_S ?? 14) };
if (!(cfg.minS > 0 && cfg.minS <= cfg.maxS)) { console.error("SNAPSHOT_PACE_MIN_S must be > 0 and <= SNAPSHOT_PACE_MAX_S"); process.exit(2); }
const OUT = join(VAULT, "_sources", "linkedin-export");
const CSV = join(OUT, `Headlines-${localDate()}.csv`);
const LOG = join(VAULT, "_sources", "linkedin-experience", "_snapshot.log");
const log = (s) => { const l = `${new Date().toISOString()} ${s}`; console.log(l); if (!DRY) appendFileSync(LOG, l + "\n"); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (DRY) {
  console.log("plan (nothing opened, nothing written):");
  console.log(`  open ${PAGES.connections}, read rows, scroll up to ${MAX_LOADS} times until 2 scrolls add no rows`);
  console.log(`  pacing: ${cfg.minS}-${cfg.maxS}s between loads; no takeBudget (profile cap untouched)`);
  console.log(`  write ${CSV}`);
  console.log(`  log   ${LOG}`);
  process.exit(0);
}

mkdirSync(OUT, { recursive: true });
mkdirSync(join(VAULT, "_sources", "linkedin-experience"), { recursive: true });
const lock = acquireLock(VAULT, "snapshot", new Date());
if (!lock.ok) { console.error(`locked by ${JSON.stringify(lock.holder)}`); process.exit(4); }

const bc = await connect();
const urlByLabel = new Map();
let tab, loads = 0, rows = [], stop = "", code = 0, emptyScrolls = 0, lastRef;
const MORE = /- (?:button|link) "(?:Show more results|Load more|Show more)[^"]*" \[ref=(\w+)[\s\]]/i;

async function readAll() {
  const pt = await bc.send("page_text", { tabId: tab });
  const g = guardCheck(pt);
  if (g) return { g };
  const snap = await bc.send("snapshot", { tabId: tab });
  const links = [];
  let lastLinkRef;
  for (const l of profileLinks(snap.yaml, 600)) {
    lastLinkRef = l.ref;
    if (!urlByLabel.has(l.label)) {
      const a = await bc.send("dom_attr", { tabId: tab, ref: l.ref, attrs: ["href"] });
      const sl = slugOf(a?.attrs?.href);
      urlByLabel.set(l.label, sl ? `https://www.linkedin.com/in/${sl}/` : "");
    }
    links.push({ label: l.label, url: urlByLabel.get(l.label) });
  }
  return { text: String(pt.text ?? pt ?? ""), links, lastRef: lastLinkRef, more: MORE.exec(String(snap.yaml ?? ""))?.[1] };
}

try {
  const r = await bc.send("open_tab", { url: PAGES.connections, active: false });
  tab = r.id ?? r.tabId;
  await sleep(9000);
  for (;;) {
    const page = await readAll();
    if (page.g) { stop = page.g === "signedOut" ? "signed out" : "guard text"; code = page.g === "signedOut" ? SIGNED_OUT_EXIT : 5; break; }
    const before = rows.length;
    const parsed = parseConnectionRows(page.text, page.links);
    if (parsed.length >= rows.length) rows = parsed;
    const step = nextStep({ loads, maxLoads: MAX_LOADS, rowsBefore: before, rowsNow: rows.length, emptyScrolls });
    emptyScrolls = step.emptyScrolls;
    if (step.stop) { stop = step.stop; break; }
    await sleep(paceDelayMs(cfg));
    // Infinite list: scroll the last profile link to the end of the viewport (no click); the button is only a fallback.
    if (page.more) await bc.send("click", { tabId: tab, ref: page.more });
    else await bc.send("scroll", page.lastRef ? { tabId: tab, ref: page.lastRef } : { tabId: tab });
    loads++;
    await sleep(4000);
  }
} catch (e) { stop = `error: ${e?.message ?? e}`; code = 5; }
finally { if (tab !== undefined) { try { await bc.send("close_tab", { tabId: tab }); } catch {} } }

if (rows.length && code !== SIGNED_OUT_EXIT) { writeFileSync(CSV, connectionsCsv(rows)); log(`wrote ${CSV}`); }
log(`snapshot: loads=${loads} rows=${rows.length} stop=${stop}`);
bc.close();
lock.release?.();
process.exit(code);

// Daily read-only "what's new" pass over LinkedIn via the browsr bridge: new connections, pending invitations (listed only),
// new messages (thread list only, no thread is opened). 3 page loads, paced. Bridge ops: open_tab, page_text, snapshot (dom_snapshot),
// dom_attr, close_tab. Never clicks, types, accepts, messages or connects.
// New connections: existing card -> `linkedin set --url`; no card -> `add linkedin` (loads one profile, max 3 per run, each takes budget),
// falling back to a minimal card file. Messages -> history line on the matching card (unmatched: log only, no card).
// Usage: ROLODEX_VAULT=<vault> ROLODEX_DIR=<rolodex repo> [BROWSR_DIST=<dir>] node linkedin-whatsnew.mjs [--dry-run]
// State: <vault>/_sources/linkedin-experience/_whatsnew-state.json {lastConnectionsAt,lastMessagesAt,seen:[hashes]}, written after a clean run only.
// Exit: 0 ok, 2 usage, 3 signed out, 4 locked, 5 budget exhausted / unclean run.
import { resolveBun } from "./rolodex-env.mjs";
import { readdirSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { normName, labelMatchesName } from "./linkedin-parse.mjs";
import { connect, SIGNED_OUT_EXIT } from "./linkedin-people.mjs";
import { parseCard } from "./rolodex-candidates.mjs";
import { paceConfig, paceDelayMs, takeBudget, acquireLock } from "./linkedin-pace.mjs";
import { PAGES, guardCheck, parseConnections, parseInvitations, parseThreads, profileLinks, messageLine, lineHash, slugOf, addHistoryLine } from "./linkedin-whatsnew-parse.mjs";

const VAULT = process.env.ROLODEX_VAULT;
const RDIR = process.env.ROLODEX_DIR;
if (!VAULT || !RDIR) { console.error("set ROLODEX_VAULT and ROLODEX_DIR"); process.exit(2); }
const DRY = process.argv.includes("--dry-run");
const OUT = join(VAULT, "_sources", "linkedin-experience");
const LOG = join(OUT, "_whatsnew.log");
const STATE = join(OUT, "_whatsnew-state.json");
const MAX_NEW_CARDS = 3;
const log = (s) => { const l = `${new Date().toISOString()} ${s}`; console.log(l); if (!DRY) appendFileSync(LOG, l + "\n"); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = new Date().toISOString().slice(0, 10);

function loadState() {
  const back = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  let s = {};
  try { s = JSON.parse(readFileSync(STATE, "utf8")); } catch {}
  return { lastConnectionsAt: s.lastConnectionsAt || back, lastMessagesAt: s.lastMessagesAt || back, seen: Array.isArray(s.seen) ? s.seen : [], fresh: !existsSync(STATE) };
}
const state = loadState();
const cfg = paceConfig(process.env);

if (DRY) {
  console.log("plan (nothing opened, nothing written):");
  console.log(`  1 connections: ${PAGES.connections}  (keep Connected >= ${state.lastConnectionsAt})`);
  console.log(`  2 invitations: ${PAGES.invitations}  (list only -> _invitations.json)`);
  console.log(`  3 messages:    ${PAGES.messages}  (thread list only, >= ${state.lastMessagesAt})`);
  console.log(`  pacing: ${JSON.stringify(cfg)}; 1 budget unit per page load (+1 per new card created, max ${MAX_NEW_CARDS})`);
  console.log(`  state: ${state.fresh ? "none yet (7-day baseline)" : STATE}; seen hashes: ${state.seen.length}`);
  console.log("  bridge ops: open_tab, page_text, snapshot, dom_attr, close_tab");
  process.exit(0);
}

mkdirSync(OUT, { recursive: true });
const lock = acquireLock(VAULT, "whatsnew", new Date());
if (!lock.ok) { console.error(`locked by ${JSON.stringify(lock.holder)}`); process.exit(4); }

const rolodex = (args) => execFileSync(resolveBun(), ["src/cli.ts", ...args], { cwd: RDIR, stdio: "ignore" });
const cardPath = (f) => join(VAULT, "Contacts", f);
const cards = readdirSync(join(VAULT, "Contacts")).filter((f) => f.endsWith(".md")).sort()
  .map((f) => { const c = parseCard(readFileSync(cardPath(f), "utf8")); return c ? { ...c, file: f, name: c.name || f.replace(/\.md$/, "") } : null; }).filter(Boolean);
/** Existing card by LinkedIn slug, else by unique normalised name. */
function findCard(name, url) {
  const sl = slugOf(url);
  if (sl) { const c = cards.find((x) => slugOf(x.linkedinUrl) === sl); if (c) return { card: c }; }
  const hits = cards.filter((x) => normName(x.name) === normName(name));
  return hits.length === 1 ? { card: hits[0] } : { ambiguous: hits.length > 1 };
}

// ---- the only place that creates cards / writes history: easy to swap for a rolodex command ----
function addHistory(card, line) {
  const p = cardPath(card.file);
  const body = readFileSync(p, "utf8");
  const nb = addHistoryLine(body, line);
  if (nb !== body) writeFileSync(p, nb);
}
function createCard(name, url, date) {
  try { rolodex(["add", "linkedin", url, "--vault", VAULT]); return "add-linkedin"; } catch {}
  const file = `${name.replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim()}.md`;
  const p = cardPath(file);
  if (existsSync(p)) return "exists";
  writeFileSync(p, `---\nname: ${name}\nlinkedin: ${url}\ncreated: ${today}\n---\n\n## History\n- LinkedIn connection ${date}\n`);
  return "minimal-card";
}

const bc = await connect();
const seen = new Set(state.seen);
const fresh = [];
let clean = true, signedOut = false, loads = 0;
const budget = () => takeBudget(VAULT, cfg);

async function load(url, withLinks) {
  if (loads++) await sleep(paceDelayMs(cfg));
  if (!budget()) { log("budget exhausted, stopping"); clean = false; return null; }
  let tab;
  try {
    const r = await bc.send("open_tab", { url, active: false });
    tab = r.id ?? r.tabId;
    await sleep(9000);
    const pt = await bc.send("page_text", { tabId: tab });
    const g = guardCheck(pt);
    if (g) { log(g === "signedOut" ? "STOP: signed out" : "STOP: LinkedIn guard text"); clean = false; signedOut = g === "signedOut"; return { stop: true }; }
    const res = { text: String(pt.text ?? pt ?? "") };
    if (withLinks) {
      const snap = await bc.send("snapshot", { tabId: tab });
      res.links = [];
      for (const l of profileLinks(snap.yaml).slice(0, 60)) {
        const a = await bc.send("dom_attr", { tabId: tab, ref: l.ref, attrs: ["href"] });
        const u = slugOf(a?.attrs?.href);
        if (u) res.links.push({ label: l.label, url: `https://www.linkedin.com/in/${u}/` });
      }
    }
    return res;
  } catch (e) { log(`error: ${e.message}`); clean = false; return null; }
  finally { if (tab !== undefined) { try { await bc.send("close_tab", { tabId: tab }); } catch {} } }
}

let maxConn = state.lastConnectionsAt, maxMsg = state.lastMessagesAt;
try {
  // 1 connections
  const p1 = await load(PAGES.connections, true);
  if (p1?.stop) throw "stop";
  if (p1) {
    const found = parseConnections(p1.text);
    const news = found.filter((c) => c.when >= state.lastConnectionsAt);
    log(`connections: ${found.length} on page, ${news.length} new`);
    let created = 0;
    for (const c of news) {
      const link = p1.links.find((l) => labelMatchesName(l.label, c.name));
      const url = link?.url ?? "";
      const key = `conn:${slugOf(url) || normName(c.name)}`;
      const h = lineHash(key, c.when);
      if (c.when > maxConn) maxConn = c.when;
      if (seen.has(h)) continue;
      const m = findCard(c.name, url);
      try {
        if (m.card) {
          if (url && slugOf(m.card.linkedinUrl) !== slugOf(url)) { rolodex(["linkedin", "set", "--vault", VAULT, "--file", m.card.file, "--url", url]); log(`connection linked: ${slugOf(url)}`); }
          else log(`connection known: ${slugOf(url) || normName(c.name)}`);
        } else if (m.ambiguous) { log(`connection ambiguous name, skipped: ${slugOf(url)}`); continue; }
        else if (!url) { log(`connection without profile url, skipped: ${c.name}`); continue; }
        else if (created >= MAX_NEW_CARDS || !budget()) { log(`new card deferred: ${slugOf(url)}`); clean = false; continue; }
        else { created++; log(`new card (${createCard(c.name, url, c.when)}): ${slugOf(url)}`); }
        fresh.push(h);
      } catch (e) { log(`connection failed ${slugOf(url)}: ${e.message}`); clean = false; }
    }
  }
  // 2 invitations (list only)
  const p2 = await load(PAGES.invitations, false);
  if (p2?.stop) throw "stop";
  if (p2) {
    const inv = parseInvitations(p2.text);
    writeFileSync(join(OUT, "_invitations.json"), JSON.stringify({ at: new Date().toISOString(), invitations: inv }, null, 2));
    log(`pending invitations: ${inv.length} (listed in _invitations.json, not touched)`);
  }
  // 3 messages
  const p3 = await load(PAGES.messages, false);
  if (p3?.stop) throw "stop";
  if (p3) {
    const threads = parseThreads(p3.text).filter((t) => t.when >= state.lastMessagesAt);
    log(`message threads with news: ${threads.length}`);
    for (const t of threads) {
      if (t.when > maxMsg) maxMsg = t.when;
      const line = messageLine(t.when, t.snippet);
      const m = findCard(t.name, "");
      if (!m.card) { log(`message from unmatched sender (${m.ambiguous ? "ambiguous" : "no card"}): ${normName(t.name).split(" ").map((w) => w[0]).join("")} ${t.when}`); continue; }
      const h = lineHash(m.card.file, line);
      if (seen.has(h)) continue;
      addHistory(m.card, line);
      fresh.push(h);
      log(`message history line: ${m.card.file.replace(/\.md$/, "").split(" ").map((w) => w[0]).join("")} ${t.when}`);
    }
  }
} catch (e) { if (e !== "stop") { log(`error: ${e?.message ?? e}`); clean = false; } }

if (clean) {
  writeFileSync(STATE, JSON.stringify({ lastConnectionsAt: maxConn, lastMessagesAt: maxMsg, seen: [...seen, ...fresh].slice(-2000) }, null, 2));
  log("clean run, state updated");
} else log("unclean run, state not updated");
bc.close();
lock.release?.();
process.exit(signedOut ? SIGNED_OUT_EXIT : clean ? 0 : 5);

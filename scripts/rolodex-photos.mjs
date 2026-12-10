// Slow, read-only LinkedIn profile-photo fetcher over the browsr bridge.
// For every Rolodex card with `linkedin:` and no `photo:`: opens /in/<slug>/, reads the profile
// photo URL with dom_images (content-script DOM read, CSP-safe), downloads it, writes a JPEG (max 400 px)
// to <vault>/_attachments/people/<card-file-slug>.jpg and adds `photo:` + `photo_source: linkedin` to the card.
// Pace: one profile per 2-3 min (linkedin-pace.mjs), daily cap, block pauses, one LinkedIn job at a time (lock).
// Stops on login wall, security check or rate-limit text. No clicks, no typing, only opens the profile URL.
// Optional ROLODEX_DIR=<rolodex repo>: use its `photo set` CLI so the card shows the photo at once.
// Usage: ROLODEX_VAULT=<vault> [BROWSR_DIST=<dir with bridge-client.js>] node rolodex-photos.mjs [max=150] [--dry-run]
// Env PRIORITY_FILE=<file>: one card file name per line; those cards go first in that order, the rest alphabetically.
// "no photo: <slug>" is retried forever with backoff 14 d, 30 d, then 60 d between tries (a later "ok" resets); 1st-degree first, after never-tried cards.
// RETRY_NO_PHOTO=1 ignores the log completely.
// ON_ADD=1: single card fetched right after it was added by hand: no daily cap, no no-photo backoff; WAIT_LOCK=<s> waits that long for the
// LinkedIn lock instead of exiting 4. The card is also appended to <vault>/_sources/linkedin-experience/_photo-next.txt, which a running batch reads
// before each profile and pulls those cards forward, so the card is the batch's next profile.
// Log: <vault>/_sources/linkedin-experience/_photos.log (slugs only, no names).
import { resolveBun } from "./rolodex-env.mjs";
import { readdirSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, unlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { pickPhoto } from "./rolodex-pick.mjs";
import { makeBridgeRetry, isBridgeDown } from "./bridge-retry.mjs";
import { isSignedOut, SIGNED_OUT_EXIT } from "./linkedin-people.mjs";
import { orderCards, planRetries, parsePriority, decodeSlug, slugFromUrl, pullForward } from "./rolodex-order.mjs";
import { paceConfig, paceDelayMs, blockPauseMs, takeBudget, acquireLock, remaining } from "./linkedin-pace.mjs";

const VAULT = process.env.ROLODEX_VAULT;
if (!VAULT) { console.error("set ROLODEX_VAULT to the vault path"); process.exit(2); }
const DIST = process.env.BROWSR_DIST || fileURLToPath(new URL("../dist", import.meta.url));
const OUT = join(VAULT, "_sources", "linkedin-experience");
const LOG = join(OUT, "_photos.log");
const PHOTOS = join(VAULT, "_attachments", "people");
const DRY = process.argv.includes("--dry-run");
const MAX = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) || 150);
const log = (s) => { const l = `${new Date().toISOString()} ${s}`; console.log(l); if (!DRY) appendFileSync(LOG, l + "\n"); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const fileSlug = (f) => norm(f.replace(/\.md$/, "")).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

const NEXT = join(OUT, "_photo-next.txt");
const ON_ADD = process.env.ON_ADD === "1";
function loadCards() {
const cards = [];
for (const f of readdirSync(join(VAULT, "Contacts"))) {
  if (!f.endsWith(".md")) continue;
  const t = readFileSync(join(VAULT, "Contacts", f), "utf8");
  const fm = /^---\n([\s\S]*?)\n---/.exec(t);
  if (!fm) continue;
  const m = /^linkedin: (https?:\/\/[^\s]*linkedin\.com\/in\/([^/\s?#]+))/m.exec(fm[1]);
  if (!m || /^photo:/m.test(fm[1])) continue;
  const nm = /^name: "?(.*?)"?\s*$/m.exec(fm[1]);
  const name = nm ? nm[1] : f.replace(/\.md$/, "");
  const slug = decodeSlug(m[2]);
  cards.push({ file: f, slug, name, out: fileSlug(f), degree1: /^linkedin_degree: "?1"?\s*$/m.test(fm[1]) });
}
cards.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
const prio = process.env.PRIORITY_FILE ? parsePriority(readFileSync(process.env.PRIORITY_FILE, "utf8")) : [];
const ordered = orderCards(cards, prio);
const plan = planRetries(ordered.cards, existsSync(LOG) ? readFileSync(LOG, "utf8") : "", Date.now(), process.env.RETRY_NO_PHOTO === "1");
return { ordered, plan, prio };
}
let { ordered, plan, prio } = loadCards();
let queue = plan.queue;
console.log(`candidates (linkedin, no photo): ${queue.length}, prioritised ${ordered.prioritised}, never tried ${plan.neverTried}, due retries ${plan.due} (1st-degree ${plan.due1} / other ${plan.dueOther}), waiting ${plan.waiting}, this run max ${MAX}`);
if (DRY) { for (const c of queue.slice(0, Math.min(MAX, 10))) console.log(`  next: ${c.file}`); process.exit(0); }
const cfg = paceConfig();
mkdirSync(OUT, { recursive: true });
if (ON_ADD && prio.length) appendFileSync(NEXT, prio.join("\n") + "\n"); // a running batch pulls these forward
const waitUntil = Date.now() + Number(process.env.WAIT_LOCK || 0) * 1000;
let lock = acquireLock(VAULT, "rolodex-photos");
while (!lock.ok && Date.now() < waitUntil) { await sleep(15000); lock = acquireLock(VAULT, "rolodex-photos"); }
if (!lock.ok) { console.error(`another LinkedIn job holds the lock: ${JSON.stringify(lock.holder)}`); process.exit(4); }
process.on("exit", () => lock.release());
if (ON_ADD) {
  // the batch may have fetched the card while we waited: reload, and drop our entry from the hand-off file
  ({ ordered, plan, prio } = loadCards()); queue = plan.queue;
  try { const keep = readFileSync(NEXT, "utf8").split(/\r?\n/).filter((l) => l && !prio.includes(l)); writeFileSync(NEXT, keep.length ? keep.join("\n") + "\n" : ""); } catch {}
  if (process.env.PRIORITY_FILE) { try { unlinkSync(process.env.PRIORITY_FILE); } catch {} } // hand-off consumed
}
mkdirSync(PHOTOS, { recursive: true });
log(`candidates ${queue.length}, never tried ${plan.neverTried}, due retries ${plan.due} (1st-degree ${plan.due1} / other ${plan.dueOther}), waiting ${plan.waiting}, this run max ${MAX}`);

const { BridgeClient } = await import(pathToFileURL(join(DIST, "bridge-client.js")).href);
const bc = new BridgeClient();
const STOP = /(authwall|Sign in to see who you already know|Join LinkedIn to see|Let.s do a quick security check|security verification|We.ve restricted your account|account has been temporarily restricted|reached the commercial use limit|We noticed some unusual activity|Too many requests)/i;

function setFrontmatter(file, rel) {
  const p = join(VAULT, "Contacts", file);
  const t = readFileSync(p, "utf8");
  const m = /^---\n[\s\S]*?\n(---)/.exec(t);
  if (!m || /^photo:/m.test(m[0])) return false;
  const at = m.index + m[0].length - 3;
  writeFileSync(p, t.slice(0, at) + `photo: ${rel}\nphoto_source: linkedin\n` + t.slice(at));
  return true;
}

// With ROLODEX_DIR set, the rolodex CLI writes frontmatter and the card photo block in one go.
function setPhoto(c, rel) {
  const dir = process.env.ROLODEX_DIR;
  if (dir) {
    try {
      execFileSync(resolveBun(), ["src/cli.ts", "photo", "set", "--vault", VAULT, "--file", c.file, "--path", rel, "--source", "linkedin"], { cwd: dir, stdio: "ignore" });
      return true;
    } catch { log(`photo set failed: ${c.slug}`); }
  }
  return setFrontmatter(c.file, rel);
}

let n = 0, drops = 0, signedOut = false, opened = 0;
const bridgeRetry = makeBridgeRetry({ log });
const work = queue.slice(); // full queue: a hand-added card beyond MAX can still be pulled forward
for (let i = 0; i < Math.min(work.length, MAX); i++) {
  if (!ON_ADD && existsSync(NEXT)) {
    // hand-added cards jump the queue: the batch's next profile
    let names = [];
    try { names = parsePriority(readFileSync(NEXT, "utf8")); writeFileSync(NEXT, ""); } catch {}
    if (names.length) { const k = pullForward(work, i, names); if (k) log(`hand-added card(s) pulled forward: ${k}`); }
  }
  const c = work[i];
  let again = false;
  if (!again && opened > 0 && opened % cfg.blockSize === 0) { const ms = blockPauseMs(cfg); log(`block of ${cfg.blockSize} done, pausing ${Math.round(ms / 60000)} min`); await sleep(ms); }
  if (!ON_ADD && !takeBudget(VAULT, cfg)) { log("daily cap reached"); break; }
  opened++;
  const url = `https://www.linkedin.com/in/${encodeURIComponent(c.slug)}/`; // decoded slug, encoded once
  let tab;
  let paced = true;
  try {
    const r = await bc.send("open_tab", { url, active: false });
    tab = r.id ?? r.tabId;
    await sleep(9000);
    const pt = await bc.send("page_text", { tabId: tab });
    if (isSignedOut(pt)) { log(`STOP: signed out on ${c.slug}`); signedOut = true; break; }
    if (STOP.test(String(pt.text ?? pt ?? ""))) { log(`STOP: LinkedIn guard text on ${c.slug}`); break; }
    // photo may lazy-load after the fixed wait: poll the same tab up to 3 times, 3 s apart
    let pick;
    for (let k = 0; k < 3 && !pick; k++) {
      if (k > 0) await sleep(3000);
      const di = await bc.send("dom_images", { tabId: tab, minWidth: 80 });
      pick = pickPhoto(di.images ?? [], c.name);
    }
    if (!pick) { log(`no photo: ${c.slug}`); continue; }
    const res = await fetch(pick.src);
    if (!res.ok) { log(`download ${res.status}: ${c.slug}`); continue; }
    const raw = join(PHOTOS, `${c.out}.raw`);
    const jpg = join(PHOTOS, `${c.out}.jpg`);
    writeFileSync(raw, Buffer.from(await res.arrayBuffer()));
    try { execFileSync("sips", ["-s", "format", "jpeg", "-Z", "400", raw, "--out", jpg], { stdio: "ignore" }); }
    finally { try { unlinkSync(raw); } catch {} }
    if (setPhoto(c, `_attachments/people/${c.out}.jpg`)) { n++; log(`ok ${n}: ${c.slug}`); }
  } catch (e) {
    log(`error ${c.slug}: ${e.message}`);
    if (isBridgeDown(e)) {
      if (++drops > 30) { log("bridge down 30 times, stopping"); break; }
      log("bridge not connected, waiting 90 s");
      paced = false;
      await sleep(90000);
      again = bridgeRetry.retry(c.slug);
    } else if (/No current window/i.test(e.message)) {
      try { execFileSync("osascript", ["-e", 'tell application "Google Chrome" to make new window']); log("opened a Chrome window"); } catch {}
      paced = false;
      await sleep(5000);
    }
  } finally {
    if (tab !== undefined) { try { await bc.send("close_tab", { tabId: tab }); } catch {} }
  }
  if (again) { i--; continue; }
  if (paced && !ON_ADD) await sleep(paceDelayMs(cfg));
}
bridgeRetry.report();
log(`run end: ${n} saved`);
bc.close();
process.exit(signedOut ? SIGNED_OUT_EXIT : 0);

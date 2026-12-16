// Slow, read-only LinkedIn enrichment of new Rolodex cards over the browsr bridge.
// For each card without `linkedin:` (created >= SINCE, or the named cards): people-search by name + company,
// unambiguous match only, then `linkedin set` (url, degree, mutuals) and the profile photo via `photo set`.
// Then, for the linked cards, the career history: /in/<slug>/details/experience/ -> <slug>.snap.txt (+ .txt) unless present,
// parsed with the rolodex parser and imported (`import experience <json>`) once at the end. --no-experience skips this.
// Linked cards without `experience:` are included in that pass; --experience-only runs only it (no search, no photo).
// Cards listed in <vault>/_sources/linkedin-experience/_refresh.txt (written by `linkedin diff --apply`) are re-crawled even with
// `experience:` and count as prioritised; a line is removed once the fetch succeeds, failures stay listed (rolodex-refresh.mjs).
// Order: refresh (experience + photo of linked cards) BEFORE any search; searches are capped at MAX_SEARCHES/day (env, default 15),
// one budget unit per card (not per query variant), and the first empty query stops further variants for that card.
// If the experience page fails twice, the main profile page is checked; when LinkedIn says it no longer exists, the card's URL is
// retired (`linkedin retire`, moves it to linkedin_old) and the card is searched again once (skipping retired slugs), then its experience fetched.
// Only open_tab / page_text / dom_* reads / close_tab; no clicks, no typing. Stops on login wall / security check.
// Usage: ROLODEX_VAULT=<vault> ROLODEX_DIR=<rolodex repo> [BROWSR_DIST=<dir>] [SINCE=YYYY-MM-DD]
//        node rolodex-enrich.mjs [--dry-run] [--no-experience | --experience-only] [card.md ...]
// Priority: env PRIORITY_FILE (one card file name per line) goes first (rolodex-order.mjs), the rest alphabetically.
// Pace: one profile per 2-3 min (linkedin-pace.mjs), daily cap, block pauses, one LinkedIn job at a time (lock). Log: <vault>/_sources/linkedin-experience/_enrich.log (slugs only, no names).
import { resolveBun, cardRel, cardPath } from "./rolodex-env.mjs";
import { readdirSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, unlinkSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { pickPhoto } from "./rolodex-pick.mjs";
import { explainMatch, normName, searchQueries } from "./linkedin-parse.mjs";
import { searchPeople, connect, STOP, isSignedOut, SIGNED_OUT_EXIT, assertSignedIn } from "./linkedin-people.mjs";
import { extractWebsite, companyLinks, readSites, saveSites } from "./rolodex-company-site.mjs";
import { parseCard, selectCandidates, orderSearch } from "./rolodex-candidates.mjs";
import { orderCards, parsePriority } from "./rolodex-order.mjs";
import { readRefresh, clearRefresh } from "./rolodex-refresh.mjs";
import { paceConfig, paceDelayMs, blockPauseMs, takeBudget, acquireLock, remaining, planDay, formatPlan } from "./linkedin-pace.mjs";
import { makeBridgeRetry, isBridgeDown } from "./bridge-retry.mjs";
import { slugFromUrl, snapPaths, fetchExperience, buildJson, importJson, retireIfGone } from "./rolodex-experience.mjs";

const VAULT = process.env.ROLODEX_VAULT;
const RDIR = process.env.ROLODEX_DIR;
if (!VAULT || !RDIR) { console.error("set ROLODEX_VAULT and ROLODEX_DIR"); process.exit(2); }
const SINCE = process.env.SINCE || "";
const MAX_SEARCHES = Number(process.env.MAX_SEARCHES ?? 15);
if (!Number.isInteger(MAX_SEARCHES) || MAX_SEARCHES < 0) { console.error(`MAX_SEARCHES must be a non-negative integer, got ${process.env.MAX_SEARCHES}`); process.exit(2); }
const argv = process.argv.slice(2);
const DRY = argv.includes("--dry-run");
const files = argv.filter((a) => !a.startsWith("--"));
const OUT = join(VAULT, "_sources", "linkedin-experience");
const LOG = join(OUT, "_enrich.log");
const PHOTOS = join(VAULT, "_attachments", "people");
const log = (s) => { const l = `${new Date().toISOString()} ${s}`; console.log(l); if (!DRY) appendFileSync(LOG, l + "\n"); };

/** Append one line to "Update Queue.md", outside the managed rolodex:index block (which is auto-regenerated). */
function queueLine(s) {
  if (DRY) { console.log(`queue: ${s}`); return; }
  const p = join(VAULT, "Update Queue.md");
  const before = existsSync(p) ? readFileSync(p, "utf8") : "";
  if (before.includes(s)) return;
  const end = before.lastIndexOf("<!-- rolodex:index:end -->");
  const head = end >= 0 ? before.slice(0, end + "<!-- rolodex:index:end -->".length) : (before ? before.trimEnd() + "\n\n" : "");
  const tail = end >= 0 ? before.slice(end + "<!-- rolodex:index:end -->".length).trimStart() : "";
  const body = [head, `- ${s}`, tail].filter((x) => x && x.trim()).join("\n\n") + "\n";
  writeFileSync(p, body);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fileSlug = (f) => normName(f.replace(/\.md$/, "")).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

function readCard(f0) {
  const f = cardRel(VAULT, f0);
  const p = cardPath(VAULT, f0);
  const c = parseCard(readFileSync(p, "utf8"));
  if (!c) return null;
  return { ...c, file: f, name: c.name || f.replace(/\.md$/, ""), createdKnown: c.created || c.historyAdded || "", created: c.created || c.historyAdded || statSync(p).birthtime.toISOString().slice(0, 10), out: fileSlug(f) };
}

const names = files.length ? files : readdirSync(join(VAULT, "Contacts")).filter((f) => f.endsWith(".md")).sort();
const EXPONLY = argv.includes("--experience-only");
const NOEXP = argv.includes("--no-experience");
const prio0 = process.env.PRIORITY_FILE ? parsePriority(readFileSync(process.env.PRIORITY_FILE, "utf8")) : [];
const allCards = names.map(readCard).filter(Boolean);
// `_refresh.txt` (linkedin diff --apply): cards whose company/position changed are re-crawled even with experience, and count as prioritised.
const refresh = readRefresh(OUT);
const refreshKeys = new Set(refresh.map((f) => f.replace(/^.*\//, "").toLowerCase()));
const prio = [...prio0, ...refresh.filter((f) => !prio0.includes(f))];
const sel = selectCandidates(allCards, { experienceOnly: EXPONLY, explicit: files.length > 0, since: SINCE, refresh: refreshKeys });
// linked cards without a photo (refresh target) — same frontmatter read as rolodex-photos.mjs
const noPhoto = allCards.filter((c) => c.hasLinkedin && !/^photo:/m.test(readFileSync(cardPath(VAULT, c.file), "utf8").match(/^---\n([\s\S]*?)\n---/)?.[1] ?? ""));
const STATE = join(OUT, "_search-state.json");
let searchState = {};
try { searchState = JSON.parse(readFileSync(STATE, "utf8")); } catch {}
const today = new Date().toISOString().slice(0, 10);
// priority file first, then new (newest first), active, backlog; recent no-match cards retried after 30 days
const ordered = files.length ? sel.search : orderSearch(sel.search, { today, state: searchState });
const queue = orderCards(ordered, prio).cards;
const extra = orderCards(sel.extra.map((x) => ({ ...x, file: x.card.file })), prio).cards;
const photoQ = orderCards(noPhoto, prio).cards;
const cfg = paceConfig();
console.log(`linked without experience: ${NOEXP ? 0 : extra.length}`);
console.log(`linked without photo: ${NOEXP ? 0 : photoQ.length}`);
console.log(`candidates (no linkedin${SINCE ? `, created >= ${SINCE}` : ""}): ${queue.length}, searches/day cap ${MAX_SEARCHES}`);
if (DRY) {
  if (!NOEXP) for (const e of extra) console.log(`  refresh experience: ${e.key}${e.changed ? " (changed)" : ""}`);
  if (!NOEXP) for (const p of photoQ) console.log(`  refresh photo: ${p.file}`);
  for (const c of queue.slice(0, MAX_SEARCHES)) console.log(`  search: ${c.file} (${c.reason ?? "named"})`);
  if (queue.length > MAX_SEARCHES) console.log(`  (${queue.length - MAX_SEARCHES} search candidates deferred to a later day)`);
  const pr = new Set(prio);
  const swiss = extra.filter((c) => pr.has(c.file)).length + photoQ.filter((c) => pr.has(c.file)).length;
  const total = (NOEXP ? 0 : extra.length + photoQ.length) + Math.min(queue.length, MAX_SEARCHES);
  console.log(`prioritised: ${swiss}, already done today: ${total ? cfg.dailyCap - remaining(VAULT, cfg) : 0}`);
  console.log(formatPlan(planDay(cfg, { swiss, other: total - swiss }, cfg.dailyCap - remaining(VAULT, cfg)), cfg));
  process.exit(0);
}
mkdirSync(OUT, { recursive: true });
const lock = acquireLock(VAULT, "rolodex-enrich");
if (!lock.ok) { console.error(`another LinkedIn job holds the lock: ${JSON.stringify(lock.holder)}`); process.exit(4); }
process.on("exit", () => lock.release());
mkdirSync(PHOTOS, { recursive: true });
log(`candidates ${queue.length}, experience-only ${NOEXP ? 0 : extra.length}`);

const rolodex = (args) => execFileSync(resolveBun(), ["src/cli.ts", ...args], { cwd: RDIR, stdio: ["ignore", "ignore", "pipe"] });
const why = (e) => String(e?.stderr?.toString().trim().split("\n").pop() || e?.message || e).slice(0, 200);
try { log(`bun: ${resolveBun()}`); } catch (e) { log(`FATAL ${e.message}`); process.exit(3); }
const bc = await connect();
let n = 0, drops = 0;
const linked = [];
const linkedSlugs = new Set();
const retired = new Set();
const retiredCards = [];
let guard = false;
let signedOut = false;
const bridgeRetry = makeBridgeRetry({ log });
const pause = () => sleep(paceDelayMs(cfg));
let opened = 0, capHit = false;
/** Count one profile page visit/search against the daily cap; block pause after every blockSize profiles. */
async function budget() {
  if (capHit) return false;
  if (opened > 0 && opened % cfg.blockSize === 0) { const ms = blockPauseMs(cfg); log(`block of ${cfg.blockSize} done, pausing ${Math.round(ms / 60000)} min`); await sleep(ms); }
  if (!takeBudget(VAULT, cfg)) { capHit = true; guard = true; log("daily cap reached"); return false; }
  opened++;
  return true;
}

async function searchPass(list, retry = false) {
  let searched = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    const key = c.out;
    let paced = true;
    let again = false;
    let tab;
    const own = new Set(c.retiredSlugs ?? []);
    if (searched >= MAX_SEARCHES) { log(`search cap ${MAX_SEARCHES} reached, deferring rest`); break; }
    if (!(await budget())) break;
    searched++; // one search unit per card, not per query variant
    log(`search ${key} (${c.reason ?? "named"})`);
    try {
      let hit = null;
      const qs = searchQueries({ name: c.name, company: c.company });
      for (let i = 0; i < qs.length && !hit; i++) {
        if (i) { await sleep(8000 + Math.floor(Math.random() * 7000)); }
        let res = await searchPeople(bc, `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(qs[i])}`);
        if (retry) res = (res ?? []).filter((r) => { const s = slugFromUrl(r?.url).toLowerCase(); return !retired.has(s) && !own.has(s); });
        const ex = explainMatch({ name: c.name, company: c.company }, res);
        hit = ex.hit;
        const top = (res ?? []).slice(0, 3).map((r) => `${r.name} | ${String(r.headline ?? "").slice(0, 60)}`).join(" ; ");
        log(`  query "${qs[i]}": ${res?.length ?? 0} results${top ? ` [${top}]` : ""} -> ${hit ? "match" : ex.reason}`);
      }
      if (!hit) { log(`no match: ${key}`); searchState[key] = today; try { writeFileSync(STATE, JSON.stringify(searchState)); } catch {} continue; }
      // A name-only match is never written as the card's linkedin link: it becomes a candidate the operator confirms.
      if (hit.nameOnly) {
        const cardName = c.name ?? c.file.replace(/\.md$/, "");
        const base = c.file.replace(/^.*\//, "").replace(/\.md$/, "");
        const link = base.startsWith("@ ") ? `[[${base}]]` : `[[${base}|${cardName}]]`;
        queueLine(`confirm LinkedIn for ${link}: ${hit.url} (name only)`);
        try {
          rolodex(["linkedin", "candidate", "--vault", VAULT, "--file", c.file, "--url", hit.url]);
          log(`candidate (name only): ${key}`);
        } catch { log(`linkedin candidate failed: ${key}`); }
        continue; // no experience/photo fetch for candidates
      }
      const set = ["linkedin", "set", "--vault", VAULT, "--file", c.file, "--url", hit.url];
      if (hit.degree) set.push("--degree", String(hit.degree));
      if (hit.mutuals?.length) set.push("--mutuals", hit.mutuals.join("; "));
      try { rolodex(set); log(`linked: ${key}`); const sl = slugFromUrl(hit.url); if (sl) { linked.push({ slug: sl, key, card: c }); linkedSlugs.add(sl); } } catch { log(`linkedin set failed: ${key}`); continue; }
      await pause();
      if (!(await budget())) break;
      const r = await bc.send("open_tab", { url: hit.url, active: false });
      tab = r.id ?? r.tabId;
      await sleep(9000);
      const pt = await bc.send("page_text", { tabId: tab });
      if (isSignedOut(pt)) { log(`STOP: signed out on ${key}`); signedOut = true; guard = true; break; }
      if (STOP.test(String(pt.text ?? pt ?? ""))) { log(`STOP: LinkedIn guard text on ${key}`); guard = true; break; }
      const di = await bc.send("dom_images", { tabId: tab, minWidth: 80 });
      const pick = pickPhoto(di.images ?? [], c.name);
      if (!pick) { log(`no photo: ${key}`); continue; }
      const dl = await fetch(pick.src);
      if (!dl.ok) { log(`download ${dl.status}: ${key}`); continue; }
      const raw = join(PHOTOS, `${c.out}.raw`);
      const jpg = join(PHOTOS, `${c.out}.jpg`);
      writeFileSync(raw, Buffer.from(await dl.arrayBuffer()));
      try { execFileSync("sips", ["-s", "format", "jpeg", "-Z", "400", raw, "--out", jpg], { stdio: "ignore" }); }
      finally { try { unlinkSync(raw); } catch {} }
      try { rolodex(["photo", "set", "--vault", VAULT, "--file", c.file, "--path", `_attachments/people/${c.out}.jpg`, "--source", "linkedin"]); n++; log(`ok ${n}: ${key}`); }
      catch (e) { log(`photo set failed: ${key}: ${why(e)}`); }
    } catch (e) {
      if (e.signedOut) { log(`STOP: signed out on search for ${key}`); signedOut = true; guard = true; break; }
      if (e.stop) { log(`STOP: LinkedIn guard text on search for ${key}`); guard = true; break; }
      log(`error ${key}: ${e.message}`);
      if (isBridgeDown(e)) {
        if (++drops > 30) { log("bridge down 30 times, stopping"); break; }
        log("bridge not connected, waiting 90 s");
        paced = false;
        await sleep(90000);
        again = bridgeRetry.retry(key);
      } else if (/No current window/i.test(e.message)) {
        try { execFileSync("osascript", ["-e", 'tell application "Google Chrome" to make new window']); log("opened a Chrome window"); } catch {}
        paced = false;
        await sleep(5000);
      }
    } finally {
      if (tab !== undefined) { try { await bc.send("close_tab", { tabId: tab }); } catch {} }
    }
    if (again) { i--; continue; }
    if (paced) await pause();
  }
}

let stopped = false;
let imported = 0;
const fetched = [];
const DIR = OUT;

/** entries: { slug, key, card }. Fetch experience; a failing page is checked and, if the profile is gone, its URL is retired. */
async function expPass(entries) {
  for (let i = 0; i < entries.length; i++) {
    const { slug, key, card } = entries[i];
    if (stopped || guard) { stopped = true; break; }
    if (!existsSync(snapPaths(DIR, slug).snap) && !(await budget())) { stopped = true; break; }
    try {
      const st = await fetchExperience(bc, DIR, slug, pause);
      log(`experience ${st}: ${key}`);
      if (st === "error") {
        await pause();
        const k = await retireIfGone(bc, slug, () => rolodex(["linkedin", "retire", "--vault", VAULT, "--file", card.file]));
        if (k === "gone") {
          log(`profile gone: ${slug}`);
          retired.add(slug.toLowerCase());
          retiredCards.push({ ...card, retiredSlugs: [...(card.retiredSlugs ?? []), slug.toLowerCase()] });
        }
      } else {
        fetched.push(slug);
        if (refreshKeys.has(String(card.file).replace(/^.*\//, "").toLowerCase())) {
          try { log(`refresh cleared: ${key} (${clearRefresh(DIR, card.file).length} left)`); } catch (e) { log(`refresh clear failed: ${key}: ${e.message}`); }
        }
      }
      if (st === "saved" || st === "error") await pause();
    } catch (e) {
      if (e.signedOut) { log(`STOP: signed out on experience for ${key}`); signedOut = true; stopped = true; }
      else if (e.stop) { log(`STOP: LinkedIn guard text on experience for ${key}`); stopped = true; }
      else {
        log(`experience error ${key}: ${e.message}`);
        if (isBridgeDown(e)) {
          await sleep(90000);
          if (bridgeRetry.retry(`experience ${key}`)) { i--; continue; }
          break;
        }
        await pause();
      }
    }
  }
}

await searchPass(queue);
stopped = guard;
if (!NOEXP) {
  const first = linked.length;
  await expPass([...linked, ...extra.filter((e) => !linkedSlugs.has(e.slug))]);
  const second = retiredCards.splice(0);
  if (second.length && !stopped && !guard) {
    log(`re-search after retire: ${second.length}`);
    await searchPass(second, true);
    stopped = guard;
    await expPass(linked.slice(first));
  }
  const have = fetched.filter((s) => existsSync(snapPaths(DIR, s).snap));
  if (have.length) {
    try {
      const jf = join(OUT, "_enrich-experience.json");
      imported = buildJson(RDIR, DIR, have, jf);
      if (imported) log(`experience import: ${importJson(RDIR, VAULT, jf).split("\n")[0]}`);
      try { unlinkSync(jf); } catch {}
    } catch (e) { log(`experience import failed: ${e.message}`); }
  }
}
// Opt-in company websites: experience snapshots (already fetched) link /company/<slug>/. With ROLODEX_COMPANY_PAGES=N (default 0 = off)
// open at most N company pages (same daily budget + pace, read-only page_text) and record "Website" -> <vault>/_sources/company-websites.json.
const COMPANY_PAGES = Number(process.env.ROLODEX_COMPANY_PAGES ?? 0);
if (!Number.isInteger(COMPANY_PAGES) || COMPANY_PAGES < 0) { log(`ROLODEX_COMPANY_PAGES invalid: ${process.env.ROLODEX_COMPANY_PAGES}`); }
else if (COMPANY_PAGES > 0 && !NOEXP && !stopped && !guard) {
  const known = readSites(VAULT);
  const seen = new Set();
  const todo = [];
  for (const s of fetched) {
    try {
      for (const c of companyLinks(readFileSync(snapPaths(DIR, s).snap, "utf8"))) {
        if (!c.name || seen.has(c.slug.toLowerCase()) || c.name in known) continue;
        seen.add(c.slug.toLowerCase());
        todo.push(c);
      }
    } catch {}
  }
  const found = {};
  for (const c of todo.slice(0, COMPANY_PAGES)) {
    if (stopped || guard || !(await budget())) break;
    try {
      const r = await bc.send("open_tab", { url: `https://www.linkedin.com/company/${encodeURIComponent(c.slug)}/about/`, active: false });
      const tab = r.id ?? r.tabId;
      try {
        await sleep(9000);
        const pt = await bc.send("page_text", { tabId: tab });
        const t = String(pt.text ?? pt ?? "");
        assertSignedIn(pt);
        if (STOP.test(t)) { log(`STOP: LinkedIn guard text on company ${c.slug}`); stopped = true; break; }
        const d = extractWebsite(t);
        log(`company ${c.slug}: ${d ?? "no website"}`);
        if (d) found[c.name] = d;
      } finally { try { await bc.send("close_tab", { tabId: tab }); } catch {} }
    } catch (e) {
      if (e.signedOut) { log(`STOP: signed out on company ${c.slug}`); signedOut = true; break; }
      log(`company error ${c.slug}: ${e.message}`);
    }
    await pause();
  }
  if (Object.keys(found).length) log(`company websites: ${Object.keys(saveSites(VAULT, found)).length} total`);
}
bridgeRetry.report();
log(`run end: ${n} photos saved, ${imported} experience records imported`);
bc.close();
process.exit(signedOut ? SIGNED_OUT_EXIT : 0);

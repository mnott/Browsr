// Daily LinkedIn slot (launchd, morning). Runs strictly one job at a time inside the shared daily cap:
//   (a) linkedin-whatsnew.mjs (skipped with a log line when absent), (b) rolodex-enrich.mjs, (c) rolodex-photos.mjs.
// Any child exiting with SIGNED_OUT_EXIT (3) stops everything and writes <vault>/_sources/linkedin-experience/_stopped.json;
// the scheduler then refuses to run again that day unless --force. Exit 4 (lock held) also ends the run.
// Usage: ROLODEX_VAULT=<vault> [ROLODEX_DIR=<rolodex repo>] [PRIORITY_FILE=<file>] node linkedin-daily.mjs [--dry-run] [--force]
// Pace/cap env: PACE_MIN_S PACE_MAX_S DAILY_CAP BLOCK_SIZE BLOCK_PAUSE_MIN BLOCK_PAUSE_MAX (see linkedin-pace.mjs).
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { paceConfig, planDay, formatPlan, readCount, remaining, localDate, stoppedPath } from "./linkedin-pace.mjs";
import { SIGNED_OUT_EXIT } from "./linkedin-people.mjs";

const VAULT = process.env.ROLODEX_VAULT;
if (!VAULT) { console.error("set ROLODEX_VAULT to the vault path"); process.exit(2); }
const argv = process.argv.slice(2);
const DRY = argv.includes("--dry-run");
const FORCE = argv.includes("--force");
const here = dirname(fileURLToPath(import.meta.url));
const cfg = paceConfig();
const OUT = join(VAULT, "_sources", "linkedin-experience");
const LOG = join(OUT, "_daily.log");
const log = (s) => { const l = `${new Date().toISOString()} ${s}`; console.log(l); if (!DRY) { mkdirSync(OUT, { recursive: true }); appendFileSync(LOG, l + "\n"); } };

const today = localDate();
let stoppedToday = false;
try { stoppedToday = JSON.parse(readFileSync(stoppedPath(VAULT), "utf8")).date === today; } catch {}
const done = readCount(VAULT);
const whatsnew = join(here, "linkedin-whatsnew.mjs");
const jobs = [
  { name: "whatsnew", file: whatsnew, optional: true },
  { name: "enrich", file: join(here, "rolodex-enrich.mjs") },
  { name: "photos", file: join(here, "rolodex-photos.mjs"), args: [String(Math.max(1, cfg.dailyCap))] },
];

if (DRY) {
  console.log(`vault: ${VAULT}`);
  console.log(`stopped today: ${stoppedToday ? "yes (would refuse without --force)" : "no"}`);
  console.log(`1. whatsnew: ${existsSync(whatsnew) ? "linkedin-whatsnew.mjs" : "linkedin-whatsnew.mjs not present, would be skipped"}`);
  console.log(`2. enrich (blocks), 3. photos, sharing one cap: ${done} used today, ${remaining(VAULT, cfg)} left`);
  console.log(formatPlan(planDay(cfg, {}, done), cfg));
  console.log("on exit 3 (signed out): stop, write _stopped.json, no restart today");
  process.exit(0);
}

if (stoppedToday && !FORCE) { log("stopped earlier today (signed out), not running; use --force to override"); process.exit(0); }
if (remaining(VAULT, cfg) === 0) { log("daily cap reached, nothing to do"); process.exit(0); }

for (const j of jobs) {
  if (!existsSync(j.file)) { log(`${j.name}: ${j.file.split("/").pop()} not present, skipped`); continue; }
  if (remaining(VAULT, cfg) === 0) { log("daily cap reached, stopping"); break; }
  log(`start ${j.name}`);
  const r = spawnSync(process.execPath, [j.file, ...(j.args ?? [])], { stdio: "inherit", env: process.env });
  const code = r.status ?? (r.signal ? 128 : 1);
  log(`end ${j.name}: exit ${code}`);
  if (code === SIGNED_OUT_EXIT) {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(stoppedPath(VAULT), JSON.stringify({ date: today }));
    log("signed out: all LinkedIn work stopped for today");
    process.exit(SIGNED_OUT_EXIT);
  }
  if (code === 4) { log(`${j.name}: another LinkedIn job holds the lock, stopping`); process.exit(4); }
}
log("daily run end");

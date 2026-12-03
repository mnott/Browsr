// LinkedIn pacing rules: 2-3 min per profile (jittered), <=100 profiles/day, blocks of 35 with a 60-90 min pause, one job at a time.
// Pure helpers + small fs helpers (daily counter, lock). Run directly for a self-check.
import { readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const posInt = (name, v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got ${v}`);
  return n;
};

export function paceConfig(env = process.env) {
  const cfg = {
    minS: posInt("PACE_MIN_S", env.PACE_MIN_S ?? 120),
    maxS: posInt("PACE_MAX_S", env.PACE_MAX_S ?? 180),
    dailyCap: posInt("DAILY_CAP", env.DAILY_CAP ?? 100),
    blockSize: posInt("BLOCK_SIZE", env.BLOCK_SIZE ?? 35),
    blockPauseMinS: 60,
    blockPauseMaxS: 90,
  };
  // The pause env vars are minutes; the cfg fields keep the names fixed by the API (values are minutes).
  cfg.blockPauseMinS = posInt("BLOCK_PAUSE_MIN", env.BLOCK_PAUSE_MIN ?? 60);
  cfg.blockPauseMaxS = posInt("BLOCK_PAUSE_MAX", env.BLOCK_PAUSE_MAX ?? 90);
  if (cfg.minS > cfg.maxS) throw new Error("PACE_MIN_S must be <= PACE_MAX_S");
  if (cfg.blockPauseMinS > cfg.blockPauseMaxS) throw new Error("BLOCK_PAUSE_MIN must be <= BLOCK_PAUSE_MAX");
  return cfg;
}

const between = (lo, hi, rnd) => Math.round(lo + (hi - lo) * rnd());
export const paceDelayMs = (cfg, rnd = Math.random) => between(cfg.minS * 1000, cfg.maxS * 1000, rnd);
/** blockPauseMinS/MaxS hold minutes (60/90 by default). */
export const blockPauseMs = (cfg, rnd = Math.random) => between(cfg.blockPauseMinS * 60000, cfg.blockPauseMaxS * 60000, rnd);

const dir = (vault) => join(vault, "_sources", "linkedin-experience");
export const counterPath = (vault) => join(dir(vault), "_daily-count.json");
export const lockPath = (vault) => join(dir(vault), "_linkedin.lock");
export const stoppedPath = (vault) => join(dir(vault), "_stopped.json");

export const localDate = (now = new Date()) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
};

function atomicWrite(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export function readCount(vault, now = new Date()) {
  try {
    const j = JSON.parse(readFileSync(counterPath(vault), "utf8"));
    return j.date === localDate(now) && Number.isInteger(j.count) && j.count > 0 ? j.count : 0;
  } catch { return 0; }
}

export const remaining = (vault, cfg, now = new Date()) => Math.max(0, cfg.dailyCap - readCount(vault, now));

/** One profile opened: true and counted when under the cap, else false. */
export function takeBudget(vault, cfg, now = new Date()) {
  const n = readCount(vault, now);
  if (n >= cfg.dailyCap) return false;
  atomicWrite(counterPath(vault), JSON.stringify({ date: localDate(now), count: n + 1 }));
  return true;
}

const STALE_MS = 6 * 3600 * 1000;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

export function acquireLock(vault, jobName, now = new Date()) {
  const p = lockPath(vault);
  mkdirSync(dirname(p), { recursive: true });
  const mine = { pid: process.pid, job: jobName, since: now.toISOString() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(p, JSON.stringify(mine), { flag: "wx" });
      return { ok: true, release() { try { const h = JSON.parse(readFileSync(p, "utf8")); if (h.pid === process.pid && h.since === mine.since) unlinkSync(p); } catch {} } };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let holder = null;
      try { holder = JSON.parse(readFileSync(p, "utf8")); } catch {}
      const age = holder ? now.getTime() - new Date(holder.since).getTime() : Infinity;
      const stale = !holder || !Number.isInteger(holder.pid) || !alive(holder.pid) || !(age < STALE_MS);
      if (!stale) return { ok: false, holder };
      try { unlinkSync(p); } catch {}
    }
  }
  let holder = null;
  try { holder = JSON.parse(readFileSync(p, "utf8")); } catch {}
  return { ok: false, holder };
}

/** Blocks for today: remaining budget (cap - done), limited to the candidates when known, split by blockSize. */
export function planDay(cfg, { swiss = 0, other = 0 } = {}, done = 0) {
  const budget = Math.max(0, cfg.dailyCap - done);
  const cand = swiss + other;
  let total = cand > 0 ? Math.min(budget, cand) : budget;
  const plan = [];
  for (let i = 0; total > 0; i++) {
    const size = Math.min(cfg.blockSize, total);
    plan.push({
      index: i + 1,
      size,
      pauseBeforeMs: i === 0 ? null : { minMs: cfg.blockPauseMinS * 60000, maxMs: cfg.blockPauseMaxS * 60000 },
    });
    total -= size;
  }
  return plan;
}

export function formatPlan(plan, cfg) {
  const lines = [
    `pace: one profile per ${cfg.minS}-${cfg.maxS} s, daily cap ${cfg.dailyCap}, blocks of ${cfg.blockSize}, pause ${cfg.blockPauseMinS}-${cfg.blockPauseMaxS} min between blocks`,
  ];
  if (!plan.length) lines.push("plan: nothing to do today");
  for (const b of plan) {
    const pause = b.pauseBeforeMs ? `, after ${b.pauseBeforeMs.minMs / 60000}-${b.pauseBeforeMs.maxMs / 60000} min pause` : "";
    lines.push(`  block ${b.index}: ${b.size} profiles${pause}`);
  }
  lines.push(`total: ${plan.reduce((s, b) => s + b.size, 0)} profiles`);
  return lines.join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const assert = (c, m) => { if (!c) { console.error("FAIL " + m); process.exit(1); } };
  const v = mkdtempSync(join(tmpdir(), "pace-"));
  try {
    const cfg = paceConfig({});
    assert(cfg.minS === 120 && cfg.maxS === 180 && cfg.dailyCap === 100 && cfg.blockSize === 35, "defaults");
    let bad = false; try { paceConfig({ PACE_MIN_S: "200" }); } catch { bad = true; } assert(bad, "min>max throws");
    assert(paceDelayMs(cfg, () => 0) === 120000 && paceDelayMs(cfg, () => 1) === 180000, "delay bounds");
    assert(blockPauseMs(cfg, () => 0) === 3600000 && blockPauseMs(cfg, () => 1) === 5400000, "pause bounds");
    const d1 = new Date(2026, 11, 2, 9), d2 = new Date(2026, 11, 3, 9);
    const small = { ...cfg, dailyCap: 2 };
    assert(takeBudget(v, small, d1) && takeBudget(v, small, d1) && !takeBudget(v, small, d1), "cap");
    assert(readCount(v, d1) === 2 && remaining(v, small, d1) === 0, "count");
    assert(readCount(v, d2) === 0 && takeBudget(v, small, d2), "day rollover");
    const l1 = acquireLock(v, "a");
    assert(l1.ok && !acquireLock(v, "b").ok, "lock held");
    l1.release();
    writeFileSync(lockPath(v), JSON.stringify({ pid: 2 ** 22 + 12345, job: "dead", since: new Date().toISOString() }));
    const l2 = acquireLock(v, "c"); assert(l2.ok, "stale pid takeover"); l2.release();
    writeFileSync(lockPath(v), JSON.stringify({ pid: process.pid, job: "old", since: new Date(Date.now() - 7 * 3600000).toISOString() }));
    const l3 = acquireLock(v, "d"); assert(l3.ok, "old lock takeover"); l3.release();
    assert(planDay(cfg, { swiss: 80, other: 500 }).map((b) => b.size).join() === "35,35,30", "plan 35,35,30");
    assert(planDay(cfg, { swiss: 10, other: 5 }).map((b) => b.size).join() === "15", "plan limited by candidates");
    assert(planDay(cfg, {}, 100).length === 0, "plan empty when cap reached");
    const { execFileSync } = await import("node:child_process");
    const { readdirSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    const dir = dirname(fileURLToPath(import.meta.url));
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".mjs"))) {
      try { execFileSync(process.execPath, ["--check", join(dir, f)], { stdio: "pipe" }); } catch (e) { assert(false, `node --check ${f}: ${e.stderr}`); }
    }
    console.log("self-check ok");
  } finally { rmSync(v, { recursive: true, force: true }); }
}

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain mjs script module
import { paceConfig, paceDelayMs, blockPauseMs, takeBudget, readCount, remaining, acquireLock, lockPath, counterPath, planDay, formatPlan } from "../scripts/linkedin-pace.mjs";

let v: string;
beforeEach(() => { v = mkdtempSync(join(tmpdir(), "pace-test-")); });
afterEach(() => rmSync(v, { recursive: true, force: true }));
const cfg = paceConfig({});

describe("linkedin pace", () => {
  it("config defaults, env and validation", () => {
    expect(cfg).toMatchObject({ minS: 120, maxS: 180, dailyCap: 100, blockSize: 35 });
    expect(paceConfig({ DAILY_CAP: "10" }).dailyCap).toBe(10);
    expect(() => paceConfig({ PACE_MIN_S: "200" })).toThrow();
    expect(() => paceConfig({ BLOCK_SIZE: "0" })).toThrow();
    expect(() => paceConfig({ DAILY_CAP: "x" })).toThrow();
  });
  it("delay bounds", () => {
    expect(paceDelayMs(cfg, () => 0)).toBe(120000);
    expect(paceDelayMs(cfg, () => 1)).toBe(180000);
    expect(blockPauseMs(cfg, () => 0)).toBe(60 * 60000);
    expect(blockPauseMs(cfg, () => 1)).toBe(90 * 60000);
  });
  it("daily cap and day rollover with a fake clock", () => {
    const c = { ...cfg, dailyCap: 3 };
    const d1 = new Date(2026, 11, 2, 9), d2 = new Date(2026, 11, 3, 9);
    expect(readCount(v, d1)).toBe(0);
    expect([1, 2, 3, 4].map(() => takeBudget(v, c, d1))).toEqual([true, true, true, false]);
    expect(remaining(v, c, d1)).toBe(0);
    expect(readCount(v, d2)).toBe(0);
    expect(takeBudget(v, c, d2)).toBe(true);
    expect(existsSync(counterPath(v))).toBe(true);
  });
  it("lock: held, released, stale pid and old lock taken over", () => {
    const a = acquireLock(v, "a");
    expect(a.ok).toBe(true);
    const b = acquireLock(v, "b");
    expect(b.ok).toBe(false);
    expect(b.holder.job).toBe("a");
    a.release();
    expect(existsSync(lockPath(v))).toBe(false);
    writeFileSync(lockPath(v), JSON.stringify({ pid: 2 ** 22 + 999, job: "dead", since: new Date().toISOString() }));
    const c = acquireLock(v, "c"); expect(c.ok).toBe(true); c.release();
    writeFileSync(lockPath(v), JSON.stringify({ pid: process.pid, job: "old", since: new Date(Date.now() - 7 * 3600000).toISOString() }));
    const d = acquireLock(v, "d"); expect(d.ok).toBe(true);
    writeFileSync(lockPath(v), JSON.stringify({ pid: process.pid + 1, job: "other", since: new Date().toISOString() }));
    d.release();
    expect(existsSync(lockPath(v))).toBe(true);
  });
  it("planDay splits the remaining budget into blocks", () => {
    const p = planDay(cfg, { swiss: 50, other: 500 });
    expect(p.map((b: { size: number }) => b.size)).toEqual([35, 35, 30]);
    expect(p[0].pauseBeforeMs).toBeNull();
    expect(p[1].pauseBeforeMs).toEqual({ minMs: 3600000, maxMs: 5400000 });
    expect(planDay(cfg, { swiss: 5, other: 5 }).map((b: { size: number }) => b.size)).toEqual([10]);
    expect(planDay(cfg, { swiss: 50, other: 50 }, 70).map((b: { size: number }) => b.size)).toEqual([30]);
    expect(planDay(cfg, {}, 100)).toEqual([]);
    expect(formatPlan(p, cfg)).toContain("block 3: 30 profiles");
  });
});

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain mjs script module
import { paceConfig, paceDelayMs, blockPauseMs, takeBudget, readCount, remaining, acquireLock, lockPath, counterPath, planDay, formatPlan } from "../scripts/linkedin-pace.mjs";
// @ts-expect-error plain mjs script module
import { decodeSlug, slugFromUrl, orderCards, planRetries, pullForward, parseNoPhotoLog } from "../scripts/rolodex-order.mjs";
import { mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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

describe("photo slugs and on-add fetch", () => {
  const enc = "mihaela-moro%C5%9Fanu-579aaa186", dec = "mihaela-moroşanu-579aaa186";
  it("decodes percent-encoded slugs the same everywhere", () => {
    expect(decodeSlug(enc)).toBe(dec);
    expect(decodeSlug(dec)).toBe(dec);
    expect(decodeSlug("bad%zz")).toBe("bad%zz");
    expect(slugFromUrl(`https://www.linkedin.com/in/${enc}/`)).toBe(dec);
    const log = `2026-12-10T10:00:00Z no photo: ${enc}\n`;
    expect([...parseNoPhotoLog(log).keys()]).toEqual([dec]);
    expect(planRetries([{ slug: dec }], log, Date.parse("2026-12-11T00:00:00Z")).waiting).toBe(1);
    expect(planRetries([{ slug: enc }], log, Date.parse("2026-12-11T00:00:00Z")).waiting).toBe(1);
  });
  it("priority matches by file name, url or slug", () => {
    const cards = [{ file: "@ A.md", slug: "a" }, { file: "@ M.md", slug: dec }, { file: "@ Z.md", slug: "z" }];
    expect(orderCards(cards, [`https://www.linkedin.com/in/${enc}/`]).cards[0].file).toBe("@ M.md");
    expect(orderCards(cards, ["@ Z.md"]).cards[0].file).toBe("@ Z.md");
  });
  it("pullForward makes a hand-added card the batch's next profile", () => {
    const q = [{ file: "1", slug: "a" }, { file: "2", slug: "b" }, { file: "3", slug: dec }, { file: "4", slug: "d" }];
    expect(pullForward(q, 1, [enc])).toBe(1);
    expect(q.map((c) => c.file)).toEqual(["1", "3", "2", "4"]);
    expect(pullForward(q, 1, ["nobody"])).toBe(0);
  });
  it("ON_ADD dry-run lists the single prioritised card", () => {
    mkdirSync(join(v, "Contacts"), { recursive: true });
    writeFileSync(join(v, "Contacts", "@ Mihaela-Adriana Moroșanu.md"), `---\nname: Mihaela-Adriana Moroșanu\nlinkedin: https://www.linkedin.com/in/${enc}/\n---\n`);
    writeFileSync(join(v, "Contacts", "@ Other.md"), `---\nname: Other\nlinkedin: https://www.linkedin.com/in/other-1/\n---\n`);
    const pf = join(v, "prio.txt");
    writeFileSync(pf, "@ Mihaela-Adriana Moroșanu.md\n");
    const script = fileURLToPath(new URL("../scripts/rolodex-photos.mjs", import.meta.url));
    const r = spawnSync(process.execPath, [script, "1", "--dry-run"], { encoding: "utf8", env: { ...process.env, ROLODEX_VAULT: v, PRIORITY_FILE: pf, ON_ADD: "1", RETRY_NO_PHOTO: "1" } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("prioritised 1");
    expect(r.stdout).toContain("next: @ Mihaela-Adriana Moroșanu.md");
    expect(r.stdout).not.toContain("next: @ Other.md");
  });
});

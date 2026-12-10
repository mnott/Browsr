// Candidate ordering and no-photo skipping for rolodex-photos.mjs. Run directly for a self-check.
import { fileURLToPath } from "node:url";

/** Cards named in `priority` (file names) first, in that order; the rest keep their incoming (alphabetical) order. */
export function orderCards(cards, priority) {
  const rank = new Map();
  priority.forEach((f, i) => { if (!rank.has(f)) rank.set(f, i); });
  const first = cards.filter((c) => rank.has(c.file)).sort((a, b) => rank.get(a.file) - rank.get(b.file));
  const rest = cards.filter((c) => !rank.has(c.file));
  return { cards: [...first, ...rest], prioritised: first.length };
}

/** Slugs with a "no photo: <slug>" line in the log text. */
export function noPhotoSlugs(logText) {
  const s = new Set();
  for (const m of String(logText).matchAll(/\bno photo: (\S+)\s*$/gm)) s.add(m[1]);
  return s;
}

export const RETRY_DAYS = 14;
export const MAX_NO_PHOTO = 3; // 1 original + 2 retries

/** Per slug: { count, last (ms), permanent } from the log. A later "ok N: <slug>" clears the slug. */
export function parseNoPhotoLog(logText) {
  const m = new Map();
  for (const line of String(logText).split(/\r?\n/)) {
    let x = /^(\S+)\s+no photo permanent: (\S+)\s*$/.exec(line);
    if (x) { const e = m.get(x[2]) ?? { count: 0, last: 0, permanent: false }; e.permanent = true; m.set(x[2], e); continue; }
    x = /^(\S+)\s+no photo: (\S+)\s*$/.exec(line);
    if (x) { const e = m.get(x[2]) ?? { count: 0, last: 0, permanent: false }; e.count++; const t = Date.parse(x[1]); e.last = Number.isNaN(t) ? e.last : t; m.set(x[2], e); continue; }
    x = /^\S+\s+ok \d+: (\S+)\s*$/.exec(line);
    if (x) m.delete(x[1]);
  }
  return m;
}

/**
 * Splits ordered cards into never tried, due retries (1st-degree first), waiting (<14 d) and permanent.
 * queue = never tried, then due retries. newPermanent = slugs that just reached MAX_NO_PHOTO (to log once).
 * cards: { slug, degree1? }. override=true (RETRY_NO_PHOTO=1) ignores the log.
 */
export function planRetries(cards, logText, now = Date.now(), override = false) {
  const st = override ? new Map() : parseNoPhotoLog(logText);
  const fresh = [], due = [], newPermanent = [];
  let waiting = 0, permanent = 0;
  for (const c of cards) {
    const e = st.get(c.slug);
    if (!e) { fresh.push(c); continue; }
    if (e.permanent) { permanent++; continue; }
    if (e.count >= MAX_NO_PHOTO) { permanent++; newPermanent.push(c.slug); continue; }
    if (now - e.last < RETRY_DAYS * 86400000) { waiting++; continue; }
    due.push(c);
  }
  const dueSorted = [...due.filter((c) => c.degree1), ...due.filter((c) => !c.degree1)];
  return { queue: [...fresh, ...dueSorted], neverTried: fresh.length, due: due.length, waiting, permanent, newPermanent };
}

export function parsePriority(text) {
  return String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const assert = (c, m) => { if (!c) { console.error("FAIL " + m); process.exit(1); } };
  const mk = (f, slug) => ({ file: f, slug });
  const cards = [mk("@ Ann A.md", "ann"), mk("@ Bob B.md", "bob"), mk("@ Cy C.md", "cy"), mk("@ Di D.md", "di")];
  const pr = parsePriority("@ Cy C.md\n\n@ Missing.md\n@ Ann A.md\n");
  const o = orderCards(cards, pr);
  assert(o.cards.map((c) => c.slug).join() === "cy,ann,bob,di", "order");
  assert(o.prioritised === 2, "prioritised count");
  const np = noPhotoSlugs("2026-12-01T10:00:00Z no photo: bob\n2026-12-01T10:01:00Z ok 1: ann\n");
  assert(np.has("bob") && !np.has("ann") && np.size === 1, "no-photo parse");
  const DAY = 86400000, now = Date.parse("2026-12-10T00:00:00Z");
  const ago = (d) => new Date(now - d * DAY).toISOString();
  const log = [
    `${ago(5)} no photo: young`,
    `${ago(30)} no photo: old`,
    `${ago(30)} no photo: old1`,
    `${ago(40)} no photo: three`, `${ago(30)} no photo: three`, `${ago(20)} no photo: three`,
    `${ago(40)} no photo: perm`, `${ago(1)} no photo permanent: perm`,
    `${ago(40)} no photo: fixed`, `${ago(30)} ok 1: fixed`,
  ].join("\n");
  const pc = (slug, degree1 = false) => ({ file: slug, slug, degree1 });
  const all = ["fresh", "old", "old1", "young", "three", "perm", "fixed"].map((s) => pc(s, s === "old1"));
  const pl = planRetries(all, log, now);
  assert(pl.queue.map((c) => c.slug).join() === "fresh,fixed,old1,old", "queue: " + pl.queue.map((c) => c.slug));
  assert(pl.neverTried === 2 && pl.due === 2 && pl.waiting === 1 && pl.permanent === 2, "counts");
  assert(pl.newPermanent.join() === "three", "new permanent");
  assert(planRetries(all, log, now, true).queue.length === 7, "override");
  assert(planRetries(all, log, now + 20 * DAY).due === 3, "later young becomes due");
  console.log("self-check ok");
}

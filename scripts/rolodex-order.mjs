// Candidate ordering and no-photo backoff (14/30/60 d, repeating, never permanent) for rolodex-photos.mjs. Run directly for a self-check.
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

/** Days to wait after the n-th consecutive "no photo": 14, 30, then 60 forever. No failure is ever final. */
export function backoffDays(n) { return n <= 1 ? 14 : n === 2 ? 30 : 60; }

/** Per slug: { count, last (ms) } from the log. A later "ok N: <slug>" clears the slug. */
export function parseNoPhotoLog(logText) {
  const m = new Map();
  for (const line of String(logText).split(/\r?\n/)) {
    let x = /^(\S+)\s+no photo: (\S+)\s*$/.exec(line);
    if (x) { const e = m.get(x[2]) ?? { count: 0, last: 0 }; e.count++; const t = Date.parse(x[1]); e.last = Number.isNaN(t) ? e.last : t; m.set(x[2], e); continue; }
    x = /^\S+\s+ok \d+: (\S+)\s*$/.exec(line);
    if (x) m.delete(x[1]);
  }
  return m;
}

/**
 * Splits ordered cards into never tried, due retries (1st-degree first) and waiting.
 * A slug with n "no photo" entries is due when now - lastEntry >= backoffDays(n) days. queue = never tried, then due retries.
 * cards: { slug, degree1? }. override=true (RETRY_NO_PHOTO=1) ignores the log.
 */
export function planRetries(cards, logText, now = Date.now(), override = false) {
  const st = override ? new Map() : parseNoPhotoLog(logText);
  const fresh = [], due = [];
  let waiting = 0;
  for (const c of cards) {
    const e = st.get(c.slug);
    if (!e) { fresh.push(c); continue; }
    if (now - e.last < backoffDays(e.count) * 86400000) { waiting++; continue; }
    due.push(c);
  }
  const due1 = due.filter((c) => c.degree1), dueOther = due.filter((c) => !c.degree1);
  return { queue: [...fresh, ...due1, ...dueOther], neverTried: fresh.length, due: due.length, due1: due1.length, dueOther: dueOther.length, waiting };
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
  const due = (n, d, slug = "s") => planRetries([{ slug }], Array.from({ length: n }, (_, i) => `${ago(i === n - 1 ? d : d + 100 + (n - i))} no photo: ${slug}`).join("\n"), now).due === 1;
  assert(!due(1, 13) && due(1, 14), "n=1 13d/14d");
  assert(!due(2, 29) && due(2, 30), "n=2 29d/30d");
  assert(!due(3, 59) && due(3, 60), "n=3 59d/60d");
  assert(!due(7, 59) && due(7, 61), "n=7 never permanent");
  const okLog = `${ago(200)} no photo: r\n${ago(190)} no photo: r\n${ago(100)} ok 1: r\n${ago(20)} no photo: r`;
  assert(planRetries([{ slug: "r" }], okLog, now).due === 1, "ok resets count to n=1 (20d >= 14d)");
  assert(planRetries([{ slug: "r" }], okLog, now + 0).waiting === 0, "ok reset waiting");
  const pc = (slug, degree1 = false) => ({ file: slug, slug, degree1 });
  const lg = [`${ago(30)} no photo: a`, `${ago(30)} no photo: b`, `${ago(5)} no photo: c`].join("\n");
  const pl = planRetries([pc("fresh"), pc("a"), pc("b", true), pc("c")], lg, now);
  assert(pl.queue.map((c) => c.slug).join() === "fresh,b,a", "queue: " + pl.queue.map((c) => c.slug));
  assert(pl.neverTried === 1 && pl.due === 2 && pl.due1 === 1 && pl.dueOther === 1 && pl.waiting === 1, "counts");
  assert(planRetries([pc("a"), pc("c")], lg, now, true).queue.length === 2, "override");
  console.log("self-check ok");
}

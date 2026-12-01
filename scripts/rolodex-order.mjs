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
  console.log("self-check ok");
}

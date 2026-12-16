// Pure candidate selection for rolodex-enrich.mjs (no network, no vault writes).
import { slugFromUrl } from "./rolodex-experience.mjs";

const unq = (s) => s.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");

/** Lower-case slugs of profile URLs under `linkedin_old:` (scalar or `- url` list). */
export function retiredSlugs(fmText) {
  const out = [];
  const lines = String(fmText).split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^linkedin_old:[ \t]*(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (m[1].trim()) { const sl = slugFromUrl(unq(m[1])); if (sl) out.push(sl.toLowerCase()); continue; }
    for (i++; i < lines.length; i++) {
      const li = /^\s+-\s*(.*)$/.exec(lines[i]);
      if (!li) { i--; break; }
      const sl = slugFromUrl(unq(li[1])); if (sl) out.push(sl.toLowerCase());
    }
  }
  return out;
}

/** "[[Target|Alias]]" -> "Alias", "[[Target]]" -> "Target"; plain text unchanged. */
export function unlink(s) {
  return String(s ?? "").replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_, t, a) => a || t).trim();
}

/** Date of the first History line mentioning "added" (e.g. "- 2026-12-09 added manually"), else "". */
export function historyAddedDate(text) {
  const m = /^[-*]?\s*(\d{4}-\d{2}-\d{2})\b[^\n]*\badded\b/im.exec(text.replace(/^---\n[\s\S]*?\n---/, ""));
  return m ? m[1] : "";
}

/** Card text -> { name, company, created, hasLinkedin, linkedinUrl, hasExperience } or null without frontmatter. */
export function parseCard(text) {
  const fm = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!fm) return null;
  const get = (k) => { const m = new RegExp(`^${k}:[ \\t]*(.*)$`, "m").exec(fm[1]); return m ? unq(m[1]) : ""; };
  return {
    name: unlink(get("name")),
    company: unlink(get("company")),
    created: /^\d{4}-\d{2}-\d{2}/.exec(get("created"))?.[0] || "",
    historyAdded: historyAddedDate(text),
    hasLinkedin: /^linkedin:/m.test(fm[1]),
    linkedinUrl: get("linkedin"),
    hasExperience: /^experience:/m.test(fm[1]),
    retiredSlugs: retiredSlugs(fm[1]),
    hasMail: /^(last_mail|last_contact|last_email|mail_count|mails?):/m.test(fm[1]),
  };
}

/**
 * cards: [{ file, hasLinkedin, linkedinUrl, hasExperience, created }]. Returns
 *  search: cards to search/photo (no linkedin; none in experience-only mode),
 *  extra: already-linked cards without experience, plus the ones named in `refresh` (changed company/position),
 *         as { slug, key, changed } for the experience pass.
 * explicit = cards were named on the command line (SINCE then does not apply to the search set).
 * refresh = card file names from `_refresh.txt` (see rolodex-refresh.mjs), re-crawled even with experience.
 */
export function selectCandidates(cards, { experienceOnly = false, explicit = false, since = "", refresh = new Set() } = {}) {
  const search = experienceOnly ? [] : cards.filter((c) => !c.hasLinkedin && (explicit || !since || c.created >= since));
  const listed = new Set([...refresh].map((r) => String(r).replace(/^.*\//, "").trim().toLowerCase()));
  const extra = [];
  const seen = new Set();
  for (const c of cards) {
    if (!c.hasLinkedin) continue;
    const changed = [c.file, c.out].some((k) => listed.has(String(k ?? "").replace(/^.*\//, "").trim().toLowerCase()));
    if (c.hasExperience && !changed) continue;
    const slug = slugFromUrl(c.linkedinUrl);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    extra.push({ slug, key: c.out ?? c.file, card: c, ...(changed ? { changed: true } : {}) });
  }
  return { search, extra };
}

const DAY = 86400000;
const dayNum = (d) => Date.parse(d + "T00:00:00Z") / DAY;

/**
 * Order the search set: "new" (created within newDays, newest first), "active" (company set and mail activity),
 * "backlog" (rest, incoming order). Cards whose last "no match" is younger than retryDays are dropped.
 * state: { [key]: "YYYY-MM-DD" } of last no-match attempts. Returns [{ ...card, reason }].
 */
export function orderSearch(cards, { today, state = {}, newDays = 14, retryDays = 30 } = {}) {
  const t = dayNum(today);
  const fresh = [], active = [], backlog = [];
  for (const c of cards) {
    const key = c.out ?? c.file;
    const last = state[key];
    if (last && t - dayNum(last) < retryDays) continue;
    const made = c.createdKnown ?? c.created; // createdKnown: frontmatter date only, never a file timestamp
    if (made && t - dayNum(made) <= newDays) fresh.push({ ...c, reason: "new" });
    else if (c.company && c.hasMail) active.push({ ...c, reason: "active" });
    else backlog.push({ ...c, reason: "backlog" });
  }
  fresh.sort((a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : 0));
  return [...fresh, ...active, ...backlog];
}

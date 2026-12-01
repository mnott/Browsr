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

/** Card text -> { name, company, created, hasLinkedin, linkedinUrl, hasExperience } or null without frontmatter. */
export function parseCard(text) {
  const fm = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!fm) return null;
  const get = (k) => { const m = new RegExp(`^${k}:[ \\t]*(.*)$`, "m").exec(fm[1]); return m ? unq(m[1]) : ""; };
  return {
    name: get("name"),
    company: get("company"),
    created: /^\d{4}-\d{2}-\d{2}/.exec(get("created"))?.[0] || "",
    hasLinkedin: /^linkedin:/m.test(fm[1]),
    linkedinUrl: get("linkedin"),
    hasExperience: /^experience:/m.test(fm[1]),
    retiredSlugs: retiredSlugs(fm[1]),
  };
}

/**
 * cards: [{ file, hasLinkedin, linkedinUrl, hasExperience, created }]. Returns
 *  search: cards to search/photo (no linkedin; none in experience-only mode),
 *  extra: already-linked cards without experience as { slug, key } for the experience pass.
 * explicit = cards were named on the command line (SINCE then does not apply to the search set).
 */
export function selectCandidates(cards, { experienceOnly = false, explicit = false, since = "" } = {}) {
  const search = experienceOnly ? [] : cards.filter((c) => !c.hasLinkedin && (explicit || !since || c.created >= since));
  const extra = [];
  const seen = new Set();
  for (const c of cards) {
    if (!c.hasLinkedin || c.hasExperience) continue;
    const slug = slugFromUrl(c.linkedinUrl);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    extra.push({ slug, key: c.out ?? c.file, card: c });
  }
  return { search, extra };
}

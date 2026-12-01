// Pure helpers for LinkedIn people-search results. No bridge, no I/O.
// Self-check: node scripts/linkedin-parse.mjs --selfcheck
import { fileURLToPath } from "node:url";

export function normName(s) {
  return String(s ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Canonical https://www.linkedin.com/in/<slug>/ or null. */
export function profileSlug(href) {
  const m = /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)?linkedin\.com\/in\/([^/?#\s]+)/i.exec(String(href ?? "").trim());
  return m ? `https://www.linkedin.com/in/${m[1]}/` : null;
}

export function parseDegree(text) {
  const m = /(?:^|[^0-9])([123])(?:st|nd|rd)\b/i.exec(String(text ?? ""));
  return m ? Number(m[1]) : null;
}

/** Names from "A and B are mutual connections" / "A, B, and 3 other mutual connections". */
export function parseMutuals(text) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  const m = /^(.*?)\s+(?:is a|are|is)?\s*(?:\d+\s+other\s+)?mutual connections?\b/i.exec(t);
  if (!m) return [];
  const list = m[1].replace(/[,\s]*\b(?:is a|are|and)$/i, "").trim();
  return list
    .split(/\s*,\s*|\s+and\s+/)
    .map((s) => s.replace(/^and\s+/i, "").trim())
    .filter((s) => s && !/^\d+\s+other/i.test(s) && !/^\d+$/.test(s));
}

const tokens = (s) => normName(s).split(" ").filter(Boolean);
function nameMatches(a, b) {
  const na = normName(a), nb = normName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ta = tokens(a), tb = tokens(b);
  if (ta.length < 2 || tb.length < 2) return false;
  const first = (t) => t[0], last = (t) => t[t.length - 1];
  return first(ta) === first(tb) && last(ta) === last(tb);
}

const evidence = (r) => normName(`${r?.headline ?? ""} ${r?.current ?? ""}`);

/** Best result for the card, or null when absent or ambiguous. `nameOnly` is set when accepted without company evidence among several name hits. */
export function matchResult(card, results) {
  const hits = (results ?? []).filter((r) => nameMatches(card?.name, r?.name));
  if (hits.length === 0) return null;
  if (hits.length === 1) return hits[0];
  const company = normName(card?.company);
  if (company) {
    const first = company.split(" ").find((w) => w.length > 2) || company;
    // substring also covers "chez X", "bei X", "@ X" and subsidiaries named "X ..."
    const by = (needle) => hits.filter((r) => evidence(r).includes(needle));
    let c = by(company);
    if (c.length === 0) c = by(first);
    if (c.length === 1) return c[0];
    if (c.length > 1) return null;
  }
  const full = normName(card?.name);
  const exact = hits.filter((r) => normName(r.name) === full);
  return exact.length === 1 ? { ...exact[0], nameOnly: true } : null;
}

function selfcheck() {
  let bad = 0;
  const eq = (label, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) { bad++; console.error(`FAIL ${label}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); }
  };
  eq("norm", normName("  Ánä-Müller,  O'Neil "), "ana muller o neil");
  eq("slug", profileSlug("https://www.linkedin.com/in/ana-b/?x=1#h"), "https://www.linkedin.com/in/ana-b/");
  eq("slug2", profileSlug("https://de.linkedin.com/in/ana-b"), "https://www.linkedin.com/in/ana-b/");
  eq("slug3", profileSlug("https://www.linkedin.com/company/x/"), null);
  eq("deg1", parseDegree("• 2nd"), 2);
  eq("deg2", parseDegree("3rd degree connection"), 3);
  eq("deg3", parseDegree("1st"), 1);
  eq("deg4", parseDegree("hello"), null);
  eq("mut1", parseMutuals("Ana Beispiel and Max Mustermann are mutual connections"), ["Ana Beispiel", "Max Mustermann"]);
  eq("mut2", parseMutuals("Ana Beispiel, Max Mustermann, and 3 other mutual connections"), ["Ana Beispiel", "Max Mustermann"]);
  eq("mut3", parseMutuals("Ana Beispiel is a mutual connection"), ["Ana Beispiel"]);
  eq("mut4", parseMutuals("nothing here"), []);
  const R = (name, headline, url) => ({ name, headline, url });
  const card = { name: "Jose Beispiel", company: "Acme Widgets" };
  eq("fold", matchResult(card, [R("José Beispiel", "x", "u1")])?.url, "u1");
  eq("none", matchResult(card, [R("Other Person", "x", "u1")]), null);
  eq("tokens", matchResult({ name: "Jose Maria Beispiel", company: "" }, [R("Jose Beispiel", "", "u2")])?.url, "u2");
  eq("ambig", matchResult({ name: "Jose Beispiel", company: "" }, [R("Jose Beispiel", "a", "u1"), R("Jose Beispiel", "b", "u2")]), null);
  eq("ambig-nocompany-evidence", matchResult(card, [R("Jose Beispiel", "Dev at Foo", "u1"), R("Jose Beispiel", "Dev at Bar", "u2")]), null);
  const C = (name, headline, current, url) => ({ name, headline, current, url });
  eq("chez", matchResult(card, [R("Jose Beispiel", "Director chez Acme Widgets", "u1"), R("Jose Beispiel", "Dev at Foo", "u2")])?.url, "u1");
  eq("accent-upper", matchResult({ name: "Élodie Beispiel", company: "Acme Widgets" }, [R("Elodie Beispiel", "CTO at Acme Widgets", "u1"), R("Elodie Beispiel", "Dev at Foo", "u2")])?.url, "u1");
  eq("current-subsidiary", matchResult(card, [C("Jose Beispiel", "Head CIO Office - Director at Other", "Current: Director at Acme Widgets Capital", "u1"), C("Jose Beispiel", "Dev at Foo", "", "u2")])?.url, "u1");
  const nm = matchResult(card, [R("Jose Beispiel", "Dev at Foo", "u1"), R("José Beispiel Jr", "Dev at Bar", "u2"), R("Jose Maria Beispiel", "Dev", "u3")]);
  eq("name-only", [nm?.url, nm?.nameOnly], ["u1", true]);
  eq("tie", matchResult(card, [R("Jose Beispiel", "Dev at Foo", "u1"), R("Jose Beispiel", "CTO at Acme Widgets GmbH", "u2")])?.url, "u2");
  eq("tie-first-word", matchResult(card, [R("Jose Beispiel", "Dev at Foo", "u1"), R("Jose Beispiel", "Engineer, Acme", "u2")])?.url, "u2");
  eq("tie-both", matchResult(card, [R("Jose Beispiel", "Acme A", "u1"), R("Jose Beispiel", "Acme B", "u2")]), null);
  if (bad) { console.error(`${bad} failed`); process.exit(1); }
  console.log("selfcheck ok");
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selfcheck")) selfcheck();

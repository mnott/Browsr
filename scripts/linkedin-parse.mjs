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

/** True when a dom_snapshot link label is a person's name: exact match, or the name followed by more text
 * (current label shape: "<Name> <headline>" or "<Name>’s profile picture, open to work"). */
export function labelMatchesName(label, name) {
  const l = normName(label), n = normName(name);
  if (!l || !n) return false;
  return l === n || l.startsWith(`${n} `);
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
    .split(/\s*,\s*|\s+(?:and|&)\s+/)
    .map((s) => s.replace(/^and\s+/i, "").trim())
    .filter((s) => s && !/^\d+\s+other/i.test(s) && !/^\d+$/.test(s));
}

const DEGREE = /^(?:[123](?:st|nd|rd)|degree|connection|pro|dr|prof|mr|mrs|ms|phd|mba|msc|bsc)$/;
/** Transliteration fold: ß->ss, ø/æ/đ/ł/ð/þ, then ae/oe/ue -> a/o/u so "ü" matches both "u" and "ue". */
function skeleton(w) {
  const t = w.replace(/ß/g, "ss").replace(/ø/g, "o").replace(/æ/g, "a").replace(/œ/g, "o").replace(/[đð]/g, "d").replace(/ł/g, "l").replace(/þ/g, "th").replace(/ı/g, "i");
  return t.replace(/([aou])e/g, "$1");
}
const tokens = (s) => normName(s).split(" ").filter((w) => w && !DEGREE.test(w)).map(skeleton);
function nameMatches(a, b) {
  const ta = tokens(a), tb = tokens(b);
  if (!ta.length || !tb.length) return false;
  if (ta.join(" ") === tb.join(" ")) return true;
  if (ta.length < 2 || tb.length < 2) return false;
  const first = (t) => t[0], last = (t) => t[t.length - 1];
  if (first(ta) === first(tb) && last(ta) === last(tb)) return true;
  if (first(ta) === last(tb) && last(ta) === first(tb)) return true; // "Last First"
  const [s, l] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  return s.every((w) => l.includes(w)); // middle names / hyphenated first names, any order
}

/** Collapse "X X" to "X" and drop trailing mutual-connection fragments (", &", " is a mutual connection"). */
export function cleanName(raw) {
  let n = String(raw ?? "").replace(/\s+/g, " ").trim();
  n = n.replace(/\s*(?:,|&)?\s*(?:(?:is a|are)\s+)?mutual connections?.*$/i, "").replace(/[\s,&]+$/, "").trim();
  const w = n.split(" ");
  if (w.length >= 2 && w.length % 2 === 0 && w.slice(0, w.length / 2).join(" ") === w.slice(w.length / 2).join(" ")) n = w.slice(0, w.length / 2).join(" ");
  return n;
}

const BRAND_STOP = new Set(["and", "und", "the", "der", "die", "das", "los", "les", "del", "des", "gmbh", "inc", "ltd", "llc", "corp"]);
/** First significant word of a company (the brand), folded. */
export function brand(company) {
  const c = normName(company).split(" ").map(skeleton);
  return c.find((w) => w.length > 2 && !BRAND_STOP.has(w)) || c.join(" ");
}

/** True when a name is too generic to trust without company evidence: <=2 tokens, or one token repeated (e.g. "alex smith smith"). */
export function isCommonName(name) {
  const t = tokens(name);
  if (t.length === 0) return false;
  if (new Set(t).size < t.length) return true;
  return t.length <= 2;
}

const plain = (s) => String(s ?? "").replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_, t, a) => a || t).trim();

/** ASCII fold keeping case: strips diacritics (ș/ş->s, ț/ţ->t, ä->a ...), ß->ss, ø/æ/œ/đ/ł. */
export function foldAscii(s) {
  return String(s ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/ß/g, "ss").replace(/ø/g, "o").replace(/Ø/g, "O").replace(/æ/g, "ae").replace(/Æ/g, "Ae").replace(/œ/g, "oe").replace(/Œ/g, "Oe").replace(/[đð]/g, "d").replace(/[ĐÐ]/g, "D").replace(/ł/g, "l").replace(/Ł/g, "L");
}

/** Search keyword ladder, first hit wins: name+company, folded name+company, first given name+last+company (folded), name+brand, folded name. Deduplicated. */
export function searchQueries(card) {
  const name = plain(card?.name), company = plain(card?.company);
  const first = company.split(/\s+/).find((w) => normName(w).length > 2) || company.split(/\s+/)[0] || "";
  const fName = foldAscii(name), fCompany = foldAscii(company), fFirst = foldAscii(first);
  const parts = fName.split(/\s+/).filter(Boolean);
  const short = parts.length >= 2 ? `${parts[0].split("-")[0]} ${parts[parts.length - 1]}` : "";
  const oparts = name.split(/\s+/).filter(Boolean);
  const last = oparts.length >= 2 ? oparts[oparts.length - 1] : "";
  const fLast = last ? parts[parts.length - 1] : "";
  return [...new Set([
    company && `${name} ${company}`,
    company && `${fName} ${fCompany}`,
    company && short && `${short} ${fCompany}`,
    first && `${name} ${first}`,
    first && `${fName} ${fFirst}`,
    name,
    fName,
    short,
    company && last && `${last} ${company}`,
    company && last && `${fLast} ${fCompany}`,
    last,
    fLast,
  ].filter(Boolean).map((q) => q.replace(/\s+/g, " ").trim()))];
}

const evidence = (r) => normName(`${r?.headline ?? ""} ${r?.current ?? ""}`).split(" ").map(skeleton).join(" ");

/** Like matchResult but also says why not: {hit, reason}. reason: "no results" | "name mismatch" | "company mismatch" | "ambiguous n". */
export function explainMatch(card, results) {
  if (!results?.length) return { hit: null, reason: "no results" };
  const hits = results.filter((r) => nameMatches(card?.name, r?.name));
  if (hits.length === 0) return { hit: null, reason: "name mismatch" };
  const company = normName(plain(card?.company));
  const b = company ? brand(company) : "";
  if (hits.length === 1) {
    if (b && evidence(hits[0]).includes(b)) return { hit: hits[0], reason: "ok" };
    if (b && !isCommonName(card?.name)) return { hit: hits[0], reason: "ok" };
    if (b && !evidence(hits[0]).trim()) return { hit: { ...hits[0], nameOnly: true }, reason: "ok (name only)" };
    if (b) return { hit: { ...hits[0], nameOnly: true }, reason: "ok (name only, company not in headline)" };
    return { hit: isCommonName(card?.name) ? { ...hits[0], nameOnly: true } : hits[0], reason: "ok" };
  }
  if (company) {
    // brand word only: substring also covers "chez X", "bei X", "@ X" and subsidiaries/variants "X ..."
    const c = hits.filter((r) => evidence(r).includes(b));
    if (c.length === 1) return { hit: c[0], reason: "ok" };
    if (c.length > 1) return { hit: null, reason: `ambiguous ${c.length}` };
  } else if (isCommonName(card?.name)) {
    const exact = hits.filter((r) => normName(r.name) === normName(card?.name));
    return exact.length === 1 ? { hit: { ...exact[0], nameOnly: true }, reason: "ok (name only)" } : { hit: null, reason: `ambiguous ${hits.length}` };
  }
  const full = normName(card?.name);
  const exact = hits.filter((r) => normName(r.name) === full);
  if (exact.length === 1) return { hit: { ...exact[0], nameOnly: true }, reason: "ok (name only)" };
  return { hit: null, reason: company ? `company mismatch (${hits.length} name hits)` : `ambiguous ${hits.length}` };
}

/** Best result for the card, or null when absent or ambiguous. `nameOnly` is set when accepted without company evidence among several name hits. */
export function matchResult(card, results) {
  return explainMatch(card, results).hit;
}

const ACTION = /^(Connect|Follow|Message|Save|Pending|Premium|Following|Next|Previous|See all|Try Premium|Status is .*)$/i;
const MUTUAL = /mutual connections?/i;
const clean = (l) => String(l ?? "").replace(/\\"/g, '"').replace(/\s+View .*$/s, "").replace(/\s*[•·].*$/s, "").trim();

/** Split a dom_snapshot yaml into listitem blocks of ordered {link,label,ref} / {text,value} entries. */
export function listItems(yaml) {
  const lines = String(yaml ?? "").split("\n");
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)- listitem\b/.exec(lines[i]);
    if (!m) continue;
    const ind = m[1].length, entries = [];
    for (let j = i + 1; j < lines.length; j++) {
      const ln = lines[j];
      if (!ln.trim()) continue;
      if (ln.search(/\S/) <= ind) break;
      const l = /- link "((?:[^"\\]|\\.)*)"(?:\s*\[ref=(\w+)[\s\]])?/.exec(ln);
      if (l) { entries.push({ link: true, label: clean(l[1]), ref: l[2] ?? null }); continue; }
      const t = /- (?:text|paragraph|generic)(?:\s+"((?:[^"\\]|\\.)*)"|:\s*(.*))?\s*$/.exec(ln);
      const v = t && (t[1] ?? t[2]);
      if (v != null) { const val = v.replace(/^"|"$/g, "").replace(/\\"/g, '"').trim(); if (val) entries.push({ link: false, value: val }); }
    }
    items.push(entries);
  }
  return items;
}

/** Parse one listitem: name = inner name link (not the whole card text), degree, headline, location, current, mutuals. */
export function parseItem(entries) {
  const mutualLink = (e) => e.link && MUTUAL.test(e.label);
  const nameCands = entries.filter((e) => e.link && e.label && !MUTUAL.test(e.label) && !ACTION.test(e.label) && e.label.length < 80);
  const nameLink = nameCands[0] ?? null;
  const name = cleanName(nameLink?.label ?? "");
  const texts = entries.filter((e) => !e.link).map((e) => e.value);
  const degIdx = texts.findIndex((t) => /^[•·]?\s*[123](st|nd|rd)\+?(\s+degree connection)?$/i.test(t) || (/^[•·]\s*[123](st|nd|rd)/i.test(t)));
  const degree = degIdx >= 0 ? parseDegree(texts[degIdx]) : null;
  const curLine = texts.find((t) => /^(Current|Aktuell|Actuel)\s*:/i.test(t)) ?? "";
  const mutText = texts.filter((t) => MUTUAL.test(t));
  const rest = texts.slice(degIdx + 1).filter((t) => !MUTUAL.test(t) && t !== curLine && !ACTION.test(t) && !/^[•·&]$/.test(t) && normName(t) !== normName(name) && !/^(,|and|&|is a|are)$/i.test(t));
  const hasMut = mutText.length > 0 || entries.some(mutualLink);
  const mutuals = [];
  const add = (n) => { if (n && !mutuals.includes(n)) mutuals.push(n); };
  if (hasMut) {
    for (const e of entries) if (e.link && e !== nameLink && e.label && !ACTION.test(e.label) && !MUTUAL.test(e.label) && !/^\d+ other/i.test(e.label)) add(e.label);
    if (mutuals.length === 0) for (const t of [...mutText, ...entries.filter(mutualLink).map((e) => e.label)]) parseMutuals(t).forEach(add);
  }
  return { name, ref: nameLink?.ref ?? null, refs: nameCands.map((c) => c.ref).filter(Boolean), degree, headline: rest[0] ?? "", location: rest[1] ?? "", current: curLine, mutuals };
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
  const yv = (nm, mut) => [
    "- listitem [ref=s1]:", `  - link "${nm}" [ref=s2]`, '  - text: "• 2nd"', "  - text: Head of Things at Acme", "  - text: Berlin, Germany",
    ...mut, "  - button \"Connect\" [ref=s9]"].join("\n");
  const v1 = yv("Ana Beispiel", ['  - link "Max Mustermann" [ref=s3]', '  - link "Eva Muster" [ref=s4]', '  - text: "& are mutual connections"']);
  const v2 = yv("Ana Beispiel", ['  - link "Max Mustermann" [ref=s3]', '  - text: is a mutual connection']);
  const p1 = parseItem(listItems(v1)[0]), p2 = parseItem(listItems(v2)[0]);
  eq("item-name", [p1.name, p1.ref], ["Ana Beispiel", "s2"]);
  eq("item-deg", [p1.degree, p1.headline, p1.location], [2, "Head of Things at Acme", "Berlin, Germany"]);
  eq("item-mut1", p1.mutuals, ["Max Mustermann", "Eva Muster"]);
  eq("item-mut2", [p2.name, p2.mutuals], ["Ana Beispiel", ["Max Mustermann"]]);
  eq("item-card-link", parseItem(listItems(["- listitem:", '  - link "Ana Beispiel Max Mustermann & are mutual connections" [ref=s1]:', '    - link "Ana Beispiel" [ref=s2]', '    - text: "• 2nd"', "    - text: Dev at Foo", "    - text: Bonn"].join("\n"))[0]).name, "Ana Beispiel");
  eq("mut-amp", parseMutuals("Ana Beispiel & Max Mustermann are mutual connections"), ["Ana Beispiel", "Max Mustermann"]);
  eq("clean-dup", cleanName("Ana Beispiel Ana Beispiel , &"), "Ana Beispiel");
  eq("clean-dup2", cleanName("Ana Beispiel Ana Beispiel"), "Ana Beispiel");
  eq("clean-mut", cleanName("Ana Beispiel is a mutual connection"), "Ana Beispiel");
  eq("clean-mut2", cleanName("Ana Beispiel & are mutual connections"), "Ana Beispiel");
  eq("clean-keep", cleanName("Ana Ana"), "Ana");
  eq("queries", searchQueries({ name: "Ana Beispiel", company: "Acme Invent" }), ["Ana Beispiel Acme Invent", "Ana Beispiel Acme", "Ana Beispiel", "Beispiel Acme Invent", "Beispiel"]);
  eq("queries1", searchQueries({ name: "Ana Beispiel", company: "Acme" }), ["Ana Beispiel Acme", "Ana Beispiel", "Beispiel Acme", "Beispiel"]);
  eq("queries0", searchQueries({ name: "Ana Beispiel", company: "" }), ["Ana Beispiel", "Beispiel"]);
  eq("queries-fold", searchQueries({ name: "Mihaela-Adriana Moro\u0219anu", company: "Acme" }), ["Mihaela-Adriana Moro\u0219anu Acme", "Mihaela-Adriana Morosanu Acme", "Mihaela Morosanu Acme", "Mihaela-Adriana Moro\u0219anu", "Mihaela-Adriana Morosanu", "Mihaela Morosanu", "Moroșanu Acme", "Morosanu Acme", "Moroșanu", "Morosanu"]);
  eq("surname-found", matchResult({ name: "Anna-Maria Testescu", company: "Acme" }, [R("Anna Testescu", "Dev at Acme", "u1")])?.url, "u1");
  eq("surname-wrong-first", matchResult({ name: "Anna-Maria Testescu", company: "Acme" }, [R("Peter Testescu", "Dev at Acme", "u1")]), null);
  eq("cedilla", matchResult({ name: "Mihaela-Adriana Moro\u0219anu", company: "Acme" }, [R("Mihaela Moro\u015fanu", "Dev at Acme", "u1")])?.url, "u1");
  eq("fold-t", matchResult({ name: "Ana \u021aest", company: "" }, [R("Ana \u0162est", "", "u1")]) !== null, true);
  eq("fold-umlaut", foldAscii("J\u00fcrgen M\u00fcller \u00df"), "Jurgen Muller ss");
  eq("common1", isCommonName("Alex Smith"), true);
  eq("common2", isCommonName("Carlos Diaz"), true);
  eq("common3", isCommonName("Jose Maria Beispiel"), false);
  eq("common4", isCommonName("Ann-Marie Robinson"), false);
  eq("common5", isCommonName("Alex Smith Smith"), true);
  eq("common6", isCommonName(""), false);
  const nm1 = matchResult({ name: "Alex Smith", company: "" }, [R("Alex Smith", "Dev at Foo", "u1")]);
  eq("nameonly-single-common", [nm1?.url, nm1?.nameOnly], ["u1", true]);
  const ev = parseItem(listItems(["- listitem:", '  - link "Ana Beispiel Ana Beispiel , &" [ref=s1]', '  - text: "• 2nd"', "  - text: Lead | Acme Switzerland - Consulting"].join("\n"))[0]);
  eq("ev-name", ev.name, "Ana Beispiel");
  eq("ev-match", matchResult({ name: "Ana Beispiel", company: "Acme Invent" }, [{ ...ev, url: "u1" }, { name: "Ana Beispiel", headline: "Other Co", url: "u2" }])?.url, "u1");
  eq("label-exact", labelMatchesName("Jose Beispiel", "Jose Beispiel"), true);
  eq("label-headline", labelMatchesName("Jose Beispiel Head of Things at Acme", "Jose Beispiel"), true);
  eq("label-picture", labelMatchesName("Jose Beispiel’s profile picture, open to work", "Jose Beispiel"), true);
  eq("label-diacritics", labelMatchesName("Jelena Petrović Software Engineer", "Jelena Petrovic"), true);
  eq("label-prefix-negative", labelMatchesName("Annabel Smith Founder", "Anna"), false);
  eq("label-empty", labelMatchesName("", "Anna"), false);
  if (bad) { console.error(`${bad} failed`); process.exit(1); }
  console.log("selfcheck ok");
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selfcheck")) selfcheck();

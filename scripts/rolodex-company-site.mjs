// Pure helpers for the company-website capture of rolodex-enrich. Self-check: node rolodex-company-site.mjs --self-check
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Hosts that are never a company's own site (social, link shorteners, link hubs).
const REJECT = new Set([
  "linkedin.com", "lnkd.in", "bit.ly", "t.co", "tinyurl.com", "goo.gl", "ow.ly", "buff.ly", "is.gd", "rebrand.ly", "cutt.ly",
  "facebook.com", "fb.com", "fb.me", "twitter.com", "x.com", "instagram.com", "youtube.com", "youtu.be", "tiktok.com",
  "linktr.ee", "xing.com", "github.com", "medium.com", "wa.me", "api.whatsapp.com",
]);
// Second-level public suffixes (co.uk, com.au, ...), enough for the common cases without a PSL dependency.
const SLD = new Set(["co", "com", "org", "net", "gov", "edu", "ac", "or", "ne", "go"]);

/** URL or bare host -> registrable domain (lower-case, no www, no port/path/tracking), or undefined. Social/shortener hosts yield undefined. */
export function registrableDomain(url) {
  let s = String(url ?? "").trim().replace(/^[<("']+|[>)"'.,;]+$/g, "");
  if (!s || /\s/.test(s)) return undefined;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "http://" + s;
  let host;
  try { host = new URL(s).hostname.toLowerCase(); } catch { return undefined; }
  host = host.replace(/\.$/, "").replace(/^www\d*\./, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) && !/^xn--/.test(host)) return undefined;
  if (/^\d+(\.\d+){3}$/.test(host)) return undefined;
  const parts = host.split(".");
  if (parts.length < 2) return undefined;
  const tld = parts[parts.length - 1];
  if (tld.length < 2) return undefined;
  const keep = parts.length >= 3 && tld.length === 2 && SLD.has(parts[parts.length - 2]) ? 3 : 2;
  const dom = parts.slice(-keep).join(".");
  if (REJECT.has(dom)) return undefined;
  return dom;
}

/** Page text of a LinkedIn company page -> domain of its "Website" field, or undefined. */
export function extractWebsite(text) {
  const lines = String(text ?? "").split(/\r?\n/).map((l) => l.trim());
  for (let i = 0; i < lines.length; i++) {
    const m = /^Website\s*:?\s*(.*)$/i.exec(lines[i]);
    if (!m) continue;
    let cand = m[1];
    for (let j = i + 1; !cand && j < lines.length && j <= i + 3; j++) cand = lines[j];
    const d = registrableDomain((cand ?? "").split(/\s+/)[0]);
    if (d) return d;
  }
  return undefined;
}

/** Merge found {name: domain} into existing; existing entries win, invalid domains dropped. Returns a new object. */
export function mergeWebsites(existing, found) {
  const out = {};
  for (const [k, v] of Object.entries(existing && typeof existing === "object" ? existing : {})) if (typeof v === "string") out[k] = v;
  for (const [k, v] of Object.entries(found && typeof found === "object" ? found : {})) {
    const d = registrableDomain(v);
    if (k.trim() && d && !(k in out)) out[k] = d;
  }
  return out;
}

/** Company links in a page snapshot (yaml): [{slug, name}] unique by slug. Name = text of the nearest preceding link line, if any. */
export function companyLinks(yaml) {
  const out = new Map();
  let name = "";
  for (const l of String(yaml ?? "").split(/\r?\n/)) {
    const nm = /link "([^"]+)"/.exec(l);
    if (nm) name = nm[1].split(/\s+[·•]\s+|\s{2,}/)[0].replace(/\s+logo$/i, "").trim();
    const m = /linkedin\.com\/company\/([^/?#\s"']+)/i.exec(l);
    if (m && !out.has(m[1].toLowerCase())) out.set(m[1].toLowerCase(), { slug: m[1], name });
  }
  return [...out.values()];
}

export const sitesPath = (vault) => join(vault, "_sources", "company-websites.json");

export function readSites(vault) {
  try { return JSON.parse(readFileSync(sitesPath(vault), "utf8")); } catch { return {}; }
}

/** Merge found into <vault>/_sources/company-websites.json (atomic). Returns the merged map. */
export function saveSites(vault, found) {
  const p = sitesPath(vault);
  const merged = mergeWebsites(readSites(vault), found);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp${process.pid}`;
  writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n");
  renameSync(tmp, p);
  return merged;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "--self-check") {
  const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) { console.error(`FAIL ${m}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`); process.exit(1); } };
  eq(registrableDomain("https://www.Acme.com/path?utm_source=x#y"), "acme.com", "www strip");
  eq(registrableDomain("https://shop.eu.acme.io:8080/"), "acme.io", "subdomain");
  eq(registrableDomain("www.acme.co.uk/en"), "acme.co.uk", "co.uk");
  eq(registrableDomain("acme.ch"), "acme.ch", "bare host");
  for (const u of ["https://www.linkedin.com/company/x", "https://lnkd.in/abc", "bit.ly/x", "https://m.facebook.com/a", "twitter.com/a", "https://instagram.com/a", "https://linktr.ee/a"]) eq(registrableDomain(u), undefined, "reject " + u);
  for (const g of [undefined, null, "", "   ", "not a url", "localhost", "http://", "1.2.3.4", 42, {}, "a.b"]) eq(registrableDomain(g), undefined, "garbage " + JSON.stringify(g));
  eq(extractWebsite("About us\nWebsite\nhttps://www.acme.com/?trk=x\nIndustry\nSoftware"), "acme.com", "website next line");
  eq(extractWebsite("Website: https://acme.de"), "acme.de", "website same line");
  eq(extractWebsite("Website\nhttps://lnkd.in/x"), undefined, "website shortener");
  eq(extractWebsite("Industry\nSoftware"), undefined, "no website");
  eq(extractWebsite(undefined), undefined, "undefined text");
  eq(mergeWebsites({ A: "a.com" }, { A: "other.com", B: "https://www.b.org/x", C: "linkedin.com", "": "d.com" }), { A: "a.com", B: "b.org" }, "merge");
  eq(mergeWebsites(null, "junk"), {}, "merge garbage");
  eq(companyLinks('- link "Acme AG logo" [ref=e1]:\n  - /url: https://www.linkedin.com/company/acme-ag/?x=1\n- /url: https://www.linkedin.com/company/acme-ag/').map((c) => `${c.slug}|${c.name}`), ["acme-ag|Acme AG"], "company links");
  console.log("self-check ok");
}

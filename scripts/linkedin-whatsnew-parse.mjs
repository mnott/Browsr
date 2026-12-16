// Pure parsers for the daily LinkedIn "what's new" pass (connections, invitations, message list). No bridge, no I/O.
// Read-only by construction: parsers return data only, never actions. Self-check: node scripts/linkedin-whatsnew-parse.mjs
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { normName, profileSlug, labelMatchesName } from "./linkedin-parse.mjs";
import { STOP, isSignedOut } from "./linkedin-people.mjs";

export const PAGES = {
  connections: "https://www.linkedin.com/mynetwork/invite-connect/connections/",
  invitations: "https://www.linkedin.com/mynetwork/invitation-manager/",
  messages: "https://www.linkedin.com/messaging/",
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const iso = (d) => d.toISOString().slice(0, 10);
const utc = (y, m, d) => new Date(Date.UTC(y, m, d));
const lines = (t) => String(t ?? "").split(/\r?\n/).map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);

/** "signedOut" | "guard" | null for a page_text result ({text,url} or string). */
export function guardCheck(pt) {
  if (isSignedOut(pt)) return "signedOut";
  const text = typeof pt === "object" && pt ? String(pt.text ?? "") : String(pt ?? "");
  return STOP.test(text) ? "guard" : null;
}

/** LinkedIn date label -> YYYY-MM-DD or "". Handles "December 1, 2026", "Dec 1, 2026", "Dec 1", "Mon", "11:42 AM", "Today", "Yesterday", "3 days ago", "2 weeks ago", "1 month ago". */
export function parseWhen(label, now = new Date()) {
  const s = String(label ?? "").replace(/^Connected( on)?\s*/i, "").trim().toLowerCase().replace(/\.$/, "");
  const today = utc(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const back = (n) => iso(new Date(today.getTime() - n * 86400000));
  let m;
  if ((m = /^([a-z]{3})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})$/.exec(s)) && MONTHS.includes(m[1])) return iso(utc(+m[3], MONTHS.indexOf(m[1]), +m[2]));
  if ((m = /^([a-z]{3})[a-z]*\.? (\d{1,2})$/.exec(s)) && MONTHS.includes(m[1])) {
    let d = utc(today.getUTCFullYear(), MONTHS.indexOf(m[1]), +m[2]);
    if (d > today) d = utc(today.getUTCFullYear() - 1, MONTHS.indexOf(m[1]), +m[2]);
    return iso(d);
  }
  if (/^\d{1,2}:\d{2}\s*(am|pm)?$/.test(s) || s === "today") return back(0);
  if (s === "yesterday") return back(1);
  if ((m = /^(\d+) (minute|hour)s? ago$/.exec(s))) return back(0);
  if ((m = /^(\d+) (day|week|month|year)s? ago$/.exec(s))) return back(+m[1] * { day: 1, week: 7, month: 30, year: 365 }[m[2]]);
  if ((m = /^([a-z]{3})[a-z]*$/.exec(s)) && DAYS.includes(m[1])) {
    const diff = (today.getUTCDay() - DAYS.indexOf(m[1]) + 7) % 7;
    return back(diff === 0 ? 7 : diff);
  }
  return "";
}

const CONN_NOISE = /^(message|connect|remove connection|search with filters|sort by.*|recently added|first name|last name|\d[\d,.]* connections?|connections?|see all|show more|manage my network|no longer.*|.*profile photo|status is .*)$/i;
const looksName = (l) => l.length >= 2 && l.length <= 80 && !CONN_NOISE.test(l) && !/[|@]|https?:/.test(l) && !/^\d/.test(l);

/** Connections page text -> [{name, when}] in page order (name = first name-like line of the block ending in "Connected ..."). */
export function parseConnections(text, now = new Date()) {
  const ls = lines(text);
  const out = [];
  let from = 0;
  ls.forEach((l, i) => {
    if (!/^Connected\b/i.test(l)) return;
    const block = ls.slice(from, i).filter((x) => !CONN_NOISE.test(x));
    from = i + 1;
    const name = block.find(looksName);
    const when = parseWhen(l, now);
    if (name && when) out.push({ name, when });
  });
  return out;
}

/** Links from a snapshot yaml: [{label, ref}] (labels cleaned of trailing "View ..." / bullets). */
export function profileLinks(yaml, maxLen = 80) {
  const out = [];
  for (const m of String(yaml ?? "").matchAll(/- link "((?:[^"\\]|\\.)*)" \[ref=(\w+)[\s\]]/g)) {
    const label = m[1].replace(/\\"/g, '"').replace(/\s+View .*$/s, "").replace(/['’]s profile.*$/i, "").replace(/\s*[•·].*$/s, "").trim();
    if (label && label.length < maxLen && !CONN_NOISE.test(label)) out.push({ label, ref: m[2] });
  }
  return out;
}

/** Snapshot loop decision. emptyScrolls = consecutive scrolls that added no rows so far. -> {stop, emptyScrolls} | {go:true, emptyScrolls} */
export function nextStep({ loads, maxLoads, rowsBefore, rowsNow, emptyScrolls }) {
  const empty = loads > 0 && rowsNow <= rowsBefore ? emptyScrolls + 1 : 0;
  if (empty >= 2) return { stop: "no new rows after 2 scrolls", emptyScrolls: empty };
  if (loads >= maxLoads) return { stop: `MAX_LOADS ${maxLoads}`, emptyScrolls: empty };
  return { go: true, emptyScrolls: empty };
}

/** Connections page text + resolved links [{label,url}] -> [{name,url,headline,connectedOn}] deduped by slug (repeated "load more" text yields each person once).
 * Headline = the line after the name in the block ending in "Connected ...", else the label text after the name. Rows without a profile url are dropped. */
export function parseConnectionRows(text, links = [], now = new Date()) {
  const ls = lines(text);
  const out = [], seen = new Set(), used = new Set();
  let from = 0;
  ls.forEach((l, i) => {
    if (!/^Connected\b/i.test(l)) return;
    const block = ls.slice(from, i).filter((x) => !CONN_NOISE.test(x));
    from = i + 1;
    const ni = block.findIndex(looksName);
    if (ni < 0) return;
    const name = block[ni];
    const ok = (k, j) => labelMatchesName(k.label, name) && slugOf(k.url) && !used.has(j);
    let idx = links.findIndex(ok);
    if (idx < 0) idx = links.findIndex((k) => labelMatchesName(k.label, name) && slugOf(k.url));
    if (idx < 0) return;
    const link = links[idx];
    used.add(idx);
    const slug = slugOf(link.url);
    if (seen.has(slug)) return;
    seen.add(slug);
    const headline = block[ni + 1] ?? String(link.label).trim().slice(name.length).trim();
    out.push({ name, url: `https://www.linkedin.com/in/${slug}/`, headline, connectedOn: parseWhen(l, now) });
  });
  return out;
}

const csvCell = (v) => { const s = String(v ?? ""); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
/** Rows -> CSV in LinkedIn's Connections.csv shape (Position = headline; Company and Email empty). */
export function connectionsCsv(rows) {
  const head = "First Name,Last Name,URL,Email Address,Company,Position,Connected On";
  const body = rows.map((r) => {
    const i = r.name.indexOf(" ");
    const [first, last] = i < 0 ? [r.name, ""] : [r.name.slice(0, i), r.name.slice(i + 1)];
    return [first, last, r.url, "", "", r.headline, r.connectedOn].map(csvCell).join(",");
  });
  return [head, ...body].join("\n") + "\n";
}

/** Pending invitations text -> [{name, headline}]; LIST only. Blocks end at an "Ignore" line. */
export function parseInvitations(text) {
  const ls = lines(text);
  const NOISE = /^(invitations?|received|sent|manage|ignore|accept|withdraw|pending|\d+ (mutual connections?|invitations?)|.*mutual connections?|.* ago|see all|show more|people|pages|events|newsletters|catch up with.*|grow your network|.*profile photo)$/i;
  const out = [];
  let from = 0;
  ls.forEach((l, i) => {
    if (!/^ignore$/i.test(l)) return;
    const block = ls.slice(from, i).filter((x) => !NOISE.test(x) && !/^accept$/i.test(x));
    from = i + 1;
    if (!block.length) return;
    const name = block[0].replace(/\s+invited you.*$/i, "").trim();
    if (name && name.length < 80) out.push({ name, headline: block[1] ?? "" });
  });
  return out;
}

const DATE_LINE = /^(\d{1,2}:\d{2}\s*(am|pm)?|today|yesterday|mon|tue|wed|thu|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday|[A-Z][a-z]{2,8}\.? \d{1,2}(, \d{4})?)$/i;

/** Messaging list text -> [{name, when, snippet}] (threads where the other person wrote last; "You: ..." snippets skipped). */
export function parseThreads(text, now = new Date()) {
  const ls = lines(text);
  const NOISE = /^(messaging|focused|other|unread|my connections|inmail|starred|search messages|compose message|new message|sponsored|.*profile photo|status is .*|active now|available on mobile)$/i;
  const out = [];
  for (let i = 1; i < ls.length - 1; i++) {
    if (!DATE_LINE.test(ls[i])) continue;
    const name = ls[i - 1];
    const snippet = ls[i + 1];
    const when = parseWhen(ls[i], now);
    if (!when || NOISE.test(name) || DATE_LINE.test(name) || NOISE.test(snippet) || /^You:/i.test(snippet)) continue;
    out.push({ name, when, snippet });
  }
  return out;
}

/** "LinkedIn message <date>: <first 120 chars of snippet>" */
export function messageLine(date, snippet) {
  return `LinkedIn message ${date}: ${String(snippet).replace(/\s+/g, " ").trim().slice(0, 120)}`;
}
/** Stable hash of a history line for one contact key (slug or normalised name). */
export function lineHash(key, line) {
  return createHash("sha1").update(`${normName(key)}\n${line}`).digest("hex").slice(0, 16);
}
/** Slug of a profile URL, lower case. */
export function slugOf(url) { const u = profileSlug(url); return u ? u.split("/in/")[1].replace(/\/$/, "").toLowerCase() : ""; }

/** Add `- line` to the History section of a card body; unchanged when the exact line exists. */
export function addHistoryLine(body, line) {
  const entry = `- ${line}`;
  const ls = body.split("\n");
  const h = ls.findIndex((l) => /^##\s+History\s*$/.test(l));
  if (h < 0) return `${body.replace(/\s*$/, "")}\n\n## History\n${entry}\n`;
  let end = ls.length;
  for (let i = h + 1; i < ls.length; i++) if (/^##\s/.test(ls[i])) { end = i; break; }
  for (let i = h + 1; i < end; i++) if (ls[i].trim() === entry) return body;
  ls.splice(h + 1, 0, entry);
  return ls.join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const assert = (c, m) => { if (!c) { console.error("FAIL " + m); process.exit(1); } };
  const now = new Date(Date.UTC(2026, 11, 2));
  const conn = ["Connections", "412 connections", "Sort by: Recently added", "Ann Example", "Ann Example profile photo", "Engineer at Foo", "Connected on December 1, 2026", "Message", "Bob Sample", "Designer", "Connected 2 weeks ago", "Message"].join("\n");
  const c = parseConnections(conn, now);
  assert(c.length === 2 && c[0].name === "Ann Example" && c[0].when === "2026-12-01", "connections first");
  assert(c[1].name === "Bob Sample" && c[1].when === "2026-11-18", "connections relative");
  assert(profileLinks('- link "Ann Example" [ref=s1]\n- link "Message" [ref=s2]\n- link "Bob Sample’s profile" [ref=s3]').map((l) => l.label).join() === "Ann Example,Bob Sample", "links");
  const inv = ["Invitations", "Received", "Cy Test", "Founder at Bar", "3 mutual connections", "Ignore", "Accept", "Di Demo invited you", "Analyst", "Ignore", "Accept"].join("\n");
  const iv = parseInvitations(inv);
  assert(iv.length === 2 && iv[0].name === "Cy Test" && iv[0].headline === "Founder at Bar" && iv[1].name === "Di Demo", "invitations");
  const msg = ["Messaging", "Focused", "Ann Example", "11:42 AM", "Thanks for the intro, talk soon and more text", "Bob Sample", "Nov 28", "You: sent", "Cy Test", "Mon", "Hello there", "Di Demo", "Mar 3, 2025", "Old one"].join("\n");
  const t = parseThreads(msg, now);
  assert(t.length === 3 && t[0].when === "2026-12-02" && t[1].name === "Cy Test" && t[1].when === "2026-11-30" && t[2].when === "2025-03-03", "threads");
  assert(guardCheck({ text: "Sign in\nPassword", url: "https://www.linkedin.com/login" }) === "signedOut", "signed out");
  assert(guardCheck("Let's do a quick security check") === "guard", "guard");
  assert(guardCheck(msg) === null, "clean");
  const l = messageLine("2026-12-02", "x".repeat(200));
  assert(l.length === "LinkedIn message 2026-12-02: ".length + 120, "line cap");
  assert(lineHash("Ann Example", l) === lineHash("ann  example", l) && lineHash("a", l) !== lineHash("a", l + "!"), "hash");
  const b1 = addHistoryLine("---\nname: A\n---\n\n## History\n- old\n", l);
  assert(addHistoryLine(b1, l) === b1 && b1.includes(`## History\n- ${l}\n- old`), "history idempotent");
  assert(addHistoryLine("body", "x").endsWith("## History\n- x\n"), "history section");
  console.log("self-check ok");
}

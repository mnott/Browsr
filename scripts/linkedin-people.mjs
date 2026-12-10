// Read-only LinkedIn people-search reader over the browsr bridge.
// Opens a people-search URL (or reads an already open tab with --tab <id>), waits ~9 s, then reads
// page_text, dom_snapshot, dom_attr and dom_images only: no clicks, no typing. Prints a JSON array
// [{name, url, degree, headline, location, mutuals, thumb}] to stdout. Stops on login wall / security check.
// Usage: node linkedin-people.mjs "<people-search-url>" | --tab <id>   (env BROWSR_DIST=<dir with bridge-client.js>)
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { normName, profileSlug, parseDegree, parseMutuals, listItems, parseItem } from "./linkedin-parse.mjs";

export const STOP = /(authwall|Sign in to see who you already know|Join LinkedIn to see|Let.s do a quick security check|security verification|We.ve restricted your account|account has been temporarily restricted|reached the commercial use limit|We noticed some unusual activity|Too many requests)/i;
/** Exit code of the scripts when the LinkedIn session is signed out. */
export const SIGNED_OUT_EXIT = 3;
const SIGNED_OUT_PATH = /^\/(authwall|login|uas\/login|checkpoint)(\/|$|\?)/i;
/** True when a page is LinkedIn's sign-in wall: URL path /authwall, /login, /uas/login, /checkpoint, or the sign-in form text. pt = page_text result {text,url} or plain text. */
export function isSignedOut(pageText, url) {
  const text = typeof pageText === "object" && pageText ? String(pageText.text ?? "") : String(pageText ?? "");
  const u = url ?? (typeof pageText === "object" && pageText ? pageText.url : "") ?? "";
  try { if (u && SIGNED_OUT_PATH.test(new URL(String(u)).pathname)) return true; } catch {}
  if (/Sign in/i.test(text) && /Password/i.test(text)) return true;
  if (/Welcome back/i.test(text) && /(Sign in|Password)/i.test(text)) return true;
  return /Join LinkedIn|Agree\s*(&|and)\s*Join/i.test(text) && /Sign in/i.test(text);
}
/** Throws {stop, signedOut} when the page_text result shows a signed-out session. */
export function assertSignedIn(pt) {
  if (isSignedOut(pt)) throw Object.assign(new Error("STOP: signed out"), { stop: true, signedOut: true });
}
const NO_RESULTS = /No results found|Keine Ergebnisse|Aucun résultat/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function connect(dist = process.env.BROWSR_DIST || fileURLToPath(new URL("../dist", import.meta.url))) {
  const { BridgeClient } = await import(pathToFileURL(join(dist, "bridge-client.js")).href);
  return new BridgeClient();
}

const cleanLabel = (l) => l.replace(/\\"/g, '"').replace(/\s+View .*$/s, "").replace(/\s*[•·].*$/s, "").trim();

/** Split page_text into result blocks keyed by name and fill degree/headline/location/mutuals. */
function details(lines, names) {
  const out = new Map();
  const idx = [];
  let from = 0;
  for (const n of names) {
    const i = lines.findIndex((l, k) => k >= from && normName(l) === normName(n));
    idx.push(i);
    if (i >= 0) from = i + 1;
  }
  names.forEach((n, k) => {
    const i = idx[k];
    if (i < 0) return out.set(n, {});
    const next = idx.slice(k + 1).find((j) => j > i);
    const block = lines.slice(i + 1, next ?? Math.min(lines.length, i + 14));
    const mutLine = block.find((l) => /mutual connection/i.test(l));
    const curLine = block.find((l) => /^(Current|Aktuell|Actuel)\s*:/i.test(l));
    const rest = block.filter((l) => l !== mutLine && l !== curLine && !/^(Connect|Follow|Message|Save|Pending|Premium|Following|Status is .*)$/i.test(l) && !/^[•·]?\s*(1st|2nd|3rd)\+?(\s+degree connection)?$/i.test(l) && !/^[•·]$/.test(l));
    const degLine = block.find((l) => parseDegree(l) !== null && l.length < 40);
    out.set(n, { degree: degLine ? parseDegree(degLine) : null, headline: rest[0] ?? "", location: rest[1] ?? "", current: curLine ?? "", mutuals: mutLine ? parseMutuals(mutLine) : [] });
  });
  return out;
}

export async function searchPeople(bc, urlOrTab) {
  const own = typeof urlOrTab === "string";
  let tab = own ? undefined : urlOrTab;
  try {
    if (own) {
      const r = await bc.send("open_tab", { url: urlOrTab, active: false });
      tab = r.id ?? r.tabId;
      await sleep(9000);
    }
    let pt, text, snap;
    for (let attempt = 0; attempt < 2; attempt++) {
      pt = await bc.send("page_text", { tabId: tab });
      text = String(pt.text ?? pt ?? "");
      assertSignedIn(pt);
      if (STOP.test(text)) throw Object.assign(new Error("STOP: LinkedIn guard text"), { stop: true });
      snap = await bc.send("snapshot", { tabId: tab });
      // zero list items while the page shows results or is still loading: wait once and re-read (no extra page load)
      if (attempt === 0 && own && listItems(snap.yaml).length === 0 && !NO_RESULTS.test(text)) { await sleep(6000); continue; }
      break;
    }
    const links = [];
    for (const m of String(snap.yaml ?? "").matchAll(/- link "((?:[^"\\]|\\.)*)" \[ref=(s\d+)[\s\]]/g)) {
      const label = cleanLabel(m[1]);
      if (label && !/^(Connect|Follow|Message|Next|Previous|See all|Try Premium)/i.test(label) && label.length < 80) links.push({ name: label, ref: m[2] });
    }
    const people = [];
    const seen = new Set();
    for (const entries of listItems(snap.yaml)) {
      const it = parseItem(entries);
      if (!it.name) continue;
      let url = null;
      for (const ref of it.refs.slice(0, 3)) {
        const a = await bc.send("dom_attr", { tabId: tab, ref, attrs: ["href"] });
        url = profileSlug(a?.attrs?.href);
        if (url) break;
      }
      if (!url || seen.has(url)) continue;
      seen.add(url);
      people.push({ ...it, url });
    }
    if (people.length === 0) {
      for (const l of links.slice(0, 80)) {
        const a = await bc.send("dom_attr", { tabId: tab, ref: l.ref, attrs: ["href"] });
        const url = profileSlug(a?.attrs?.href);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        people.push({ name: l.name, url, fallback: true });
      }
    }
    const imgs = (await bc.send("dom_images", { tabId: tab, minWidth: 30 })).images ?? [];
    const lines = text.split("\n").map((s) => s.trim()).filter(Boolean);
    const det = details(lines, people.filter((p) => p.fallback).map((p) => p.name));
    return people.map((p) => {
      const d = p.fallback ? det.get(p.name) ?? {} : p;
      const img = imgs.find((i) => i.src && /^https?:/.test(i.src) && i.alt && normName(i.alt).includes(normName(p.name)));
      return { name: p.name, url: p.url, degree: d.degree ?? null, headline: d.headline ?? "", location: d.location ?? "", current: d.current ?? "", mutuals: d.mutuals ?? [], thumb: img?.src ?? null };
    });
  } finally {
    if (own && tab !== undefined) { try { await bc.send("close_tab", { tabId: tab }); } catch {} }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const ti = args.indexOf("--tab");
  const target = ti >= 0 ? Number(args[ti + 1]) : args.find((a) => /^https?:/.test(a));
  if (target === undefined || Number.isNaN(target)) { console.error("usage: linkedin-people.mjs <people-search-url> | --tab <id>"); process.exit(2); }
  const bc = await connect();
  try {
    console.log(JSON.stringify(await searchPeople(bc, target), null, 2));
  } catch (e) {
    console.log(JSON.stringify({ error: e.message, stop: !!e.stop }));
    bc.close();
    process.exit(1);
  }
  bc.close();
  process.exit(0);
}

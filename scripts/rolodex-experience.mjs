// Experience step of rolodex-enrich: slug <-> snapshot path logic, read-only experience page fetch, JSON build + import.
// Self-check (no network): node rolodex-experience.mjs --self-check
import { resolveBun } from "./rolodex-env.mjs";
import { existsSync, writeFileSync, readFileSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { STOP, assertSignedIn } from "./linkedin-people.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const LI_PREFIX = "https://www.linkedin.com/in/";

/** LinkedIn profile URL -> slug (decoded, lower-case-preserving), or "". */
export function slugFromUrl(url) {
  const m = /\/in\/([^/?#]+)/.exec(String(url));
  if (!m) return "";
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

/** Snapshot file paths for a slug inside <vault>/_sources/linkedin-experience. */
export function snapPaths(dir, slug) {
  return { snap: join(dir, `${slug}.snap.txt`), text: join(dir, `${slug}.txt`) };
}

export const experienceUrl = (slug) => `${LI_PREFIX}${encodeURIComponent(slug)}/details/experience/`;

/** Classify experience page text: "error" (LinkedIn error/empty state), "noexp" (real profile, no experience section), "ok". */
export function classifyPage(t) {
  const x = String(t ?? "");
  const hasExp = /^\s*Experience\s*$/m.test(x);
  const errPhrase = /something went wrong/i.test(x) || (/refresh the page/i.test(x) && /try again/i.test(x));
  if (x.trim().length < 80 || (errPhrase && !hasExp)) return "error";
  return hasExp ? "ok" : "noexp";
}

/** True if the existing text/snapshot pair is a real page (not an error page). */
export function snapshotIsReal(dir, slug) {
  const { snap, text } = snapPaths(dir, slug);
  if (!existsSync(snap)) return false;
  if (!existsSync(text)) return true;
  const t = readFileSync(text, "utf8").replace(/^#NOEXPERIENCE\s*/, "");
  return classifyPage(t) !== "error";
}

/** Move bad snapshot files for a slug into <dir>/_bad/. */
export function quarantine(dir, slug) {
  const bad = join(dir, "_bad");
  mkdirSync(bad, { recursive: true });
  for (const f of Object.values(snapPaths(dir, slug))) if (existsSync(f)) renameSync(f, join(bad, f.slice(dir.length + 1)));
}

async function loadOnce(bc, slug) {
  const r = await bc.send("open_tab", { url: experienceUrl(slug), active: false });
  const tab = r.id ?? r.tabId;
  try {
    await sleep(9000);
    const pt = await bc.send("page_text", { tabId: tab });
    const t = String(pt.text ?? pt ?? "");
    assertSignedIn(pt);
    if (STOP.test(t)) throw Object.assign(new Error("STOP: LinkedIn guard text"), { stop: true });
    const s = await bc.send("snapshot", { tabId: tab });
    return { t, yaml: String(s.yaml ?? "") };
  } finally {
    try { await bc.send("close_tab", { tabId: tab }); } catch {}
  }
}

/** Open /in/<slug>/details/experience/ read-only, save snapshot + text unless a real one is present. Returns "saved"|"present"|"noexp"|"error". Error pages are never saved. Throws {stop} on guard text. */
export async function fetchExperience(bc, dir, slug, wait = () => sleep(20000 + Math.floor(Math.random() * 20000))) {
  const { snap, text } = snapPaths(dir, slug);
  if (existsSync(snap)) {
    if (snapshotIsReal(dir, slug)) return "present";
    quarantine(dir, slug);
  }
  let p = await loadOnce(bc, slug);
  let kind = classifyPage(p.t);
  if (kind === "error") {
    await wait();
    p = await loadOnce(bc, slug);
    kind = classifyPage(p.t);
    if (kind === "error") return "error";
  }
  writeFileSync(text, kind === "noexp" ? `#NOEXPERIENCE\n${p.t}` : p.t);
  writeFileSync(snap, p.yaml);
  return kind === "noexp" ? "noexp" : "saved";
}

/** Main profile page text -> "gone" (LinkedIn says the profile does not exist) or "live". */
export function classifyProfile(text) {
  const x = String(text ?? "");
  return /this page doesn.t exist/i.test(x) || /please check your url/i.test(x) || /page not found/i.test(x) ? "gone" : "live";
}

/** Open /in/<slug>/ read-only and classify the page: "gone"|"live". Throws {stop} on guard text. */
export async function checkProfile(bc, slug) {
  const r = await bc.send("open_tab", { url: `${LI_PREFIX}${encodeURIComponent(slug)}/`, active: false });
  const tab = r.id ?? r.tabId;
  try {
    await sleep(9000);
    const pt = await bc.send("page_text", { tabId: tab });
    const t = String(pt.text ?? pt ?? "");
    assertSignedIn(pt);
    if (STOP.test(t)) throw Object.assign(new Error("STOP: LinkedIn guard text"), { stop: true });
    return classifyProfile(t);
  } finally {
    try { await bc.send("close_tab", { tabId: tab }); } catch {}
  }
}

/** checkProfile, and only when "gone" call retire(). Returns "gone"|"live". */
export async function retireIfGone(bc, slug, retire) {
  const k = await checkProfile(bc, slug);
  if (k === "gone") { await retire(); return "gone"; }
  return "live";
}

/** Parse the given slugs' snapshots with the rolodex parser (bun) into a JSON file; returns record count. */
export function buildJson(rdir, dir, slugs, outFile) {
  const helper = fileURLToPath(new URL("./rolodex-experience-json.ts", import.meta.url));
  const o = execFileSync(resolveBun(), [helper, rdir, dir, outFile, ...slugs], { encoding: "utf8" });
  return Number(o.trim()) || 0;
}

/** Import the JSON for just those cards into the vault (also refreshes the Experience section). */
export function importJson(rdir, vault, file) {
  return execFileSync(resolveBun(), ["src/cli.ts", "import", "experience", file, "--vault", vault], { cwd: rdir, encoding: "utf8" });
}

if (process.argv[2] === "--self-check") {
  const eq = (a, b, m) => { if (a !== b) { console.error(`FAIL ${m}: ${a} != ${b}`); process.exit(1); } };
  eq(slugFromUrl("https://www.linkedin.com/in/jane-doe-1a2b/"), "jane-doe-1a2b", "slug trailing slash");
  eq(slugFromUrl("https://www.linkedin.com/in/jane-doe?miniProfileUrn=x"), "jane-doe", "slug query");
  eq(slugFromUrl("https://www.linkedin.com/in/j%C3%BCrgen-x/"), "jürgen-x", "slug decode");
  eq(slugFromUrl("https://example.com/"), "", "no slug");
  const p = snapPaths("/v/_sources/linkedin-experience", "jane-doe");
  eq(p.snap, "/v/_sources/linkedin-experience/jane-doe.snap.txt", "snap path");
  eq(p.text, "/v/_sources/linkedin-experience/jane-doe.txt", "text path");
  eq(experienceUrl("jane-doe"), "https://www.linkedin.com/in/jane-doe/details/experience/", "url");
  eq(LI_PREFIX + slugFromUrl("https://www.linkedin.com/in/jane-doe/"), LI_PREFIX + "jane-doe", "roundtrip to record linkedin");
  eq(classifyProfile("This page doesn’t exist\nPlease check your URL"), "gone", "gone");
  eq(classifyProfile("Jane Doe\nExperience"), "live", "live");
  console.log("self-check ok");
}

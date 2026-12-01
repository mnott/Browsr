// Experience step of rolodex-enrich: slug <-> snapshot path logic, read-only experience page fetch, JSON build + import.
// Self-check (no network): node rolodex-experience.mjs --self-check
import { existsSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { STOP } from "./linkedin-people.mjs";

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

/** Open /in/<slug>/details/experience/ read-only, save snapshot + text unless present. Returns "saved"|"present"|"noexp". Throws {stop} on guard text. */
export async function fetchExperience(bc, dir, slug) {
  const { snap, text } = snapPaths(dir, slug);
  if (existsSync(snap)) return "present";
  const r = await bc.send("open_tab", { url: experienceUrl(slug), active: false });
  const tab = r.id ?? r.tabId;
  try {
    await sleep(9000);
    const pt = await bc.send("page_text", { tabId: tab });
    const t = String(pt.text ?? pt ?? "");
    if (STOP.test(t)) throw Object.assign(new Error("STOP: LinkedIn guard text"), { stop: true });
    const s = await bc.send("snapshot", { tabId: tab });
    const yaml = String(s.yaml ?? "");
    writeFileSync(text, t);
    writeFileSync(snap, yaml);
    return "saved";
  } finally {
    try { await bc.send("close_tab", { tabId: tab }); } catch {}
  }
}

/** Parse the given slugs' snapshots with the rolodex parser (bun) into a JSON file; returns record count. */
export function buildJson(rdir, dir, slugs, outFile) {
  const helper = fileURLToPath(new URL("./rolodex-experience-json.ts", import.meta.url));
  const o = execFileSync("bun", [helper, rdir, dir, outFile, ...slugs], { encoding: "utf8" });
  return Number(o.trim()) || 0;
}

/** Import the JSON for just those cards into the vault (also refreshes the Experience section). */
export function importJson(rdir, vault, file) {
  return execFileSync("bun", ["src/cli.ts", "import", "experience", file, "--vault", vault], { cwd: rdir, encoding: "utf8" });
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
  console.log("self-check ok");
}

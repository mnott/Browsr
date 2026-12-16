// `_refresh.txt` handling for rolodex-enrich.mjs: one card file name per line, written by
// `linkedin diff --apply` for 1st-degree connections whose company/position changed in the LinkedIn export.
// A listed card is re-crawled even when it already has `experience:`; the line is removed once the fetch succeeds.
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export const REFRESH_FILE = "_refresh.txt";
const base = (s) => String(s ?? "").replace(/^.*\//, "").trim().toLowerCase();

/** True when the refresh entry names this card (by file, basename or `out` key). */
export function namesCard(entry, card) {
  const e = base(entry);
  return !!e && (e === base(card?.file) || (!!card?.out && e === base(card.out)));
}

/** Card file names listed in the text (one per line); blanks dropped. */
export function parseRefresh(text) {
  return String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** The text without the listed cards, keeping the order of the rest. "" when nothing is left. */
export function dropRefreshed(text, keys) {
  const want = [...(keys ?? [])];
  const kept = String(text ?? "").split(/\r?\n/).filter((l) => l.trim() && !want.some((k) => namesCard(k, { file: l })));
  return kept.length ? kept.join("\n") + "\n" : "";
}

/** Path of the refresh list inside a `_sources/linkedin-experience` directory. */
export const refreshPath = (dir) => join(dir, REFRESH_FILE);

/** Card file names in `<dir>/_refresh.txt`; [] when the file is missing or unreadable. */
export function readRefresh(dir) {
  const p = refreshPath(dir);
  try { return existsSync(p) ? parseRefresh(readFileSync(p, "utf8")) : []; } catch { return []; }
}

/** Remove one card from `<dir>/_refresh.txt` after a successful fetch; the file is deleted when nothing is left. Returns the remaining names. */
export function clearRefresh(dir, file) {
  const p = refreshPath(dir);
  if (!existsSync(p)) return [];
  const rest = dropRefreshed(readFileSync(p, "utf8"), [file]);
  if (rest) writeFileSync(p, rest);
  else unlinkSync(p);
  return parseRefresh(rest);
}
// Shared helpers for the rolodex scripts: robust bun lookup (launchd PATH lacks ~/.bun/bin) and card path normalisation.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, isAbsolute, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";

/** Candidate bun locations in order: env BUN, ~/.bun/bin/bun, next to node, common brew paths. */
export function bunCandidates(env = process.env, home = homedir()) {
  return [env.BUN, join(home, ".bun", "bin", "bun"), join(process.execPath, "..", "bun"), "/opt/homebrew/bin/bun", "/usr/local/bin/bun"].filter(Boolean);
}

let cached;
/** Absolute path of bun; throws with the tried paths when none works. */
export function resolveBun(env = process.env, home = homedir()) {
  if (cached && env === process.env) return cached;
  const tried = bunCandidates(env, home);
  let found = tried.find((p) => existsSync(p));
  if (!found) {
    try { found = execFileSync("which", ["bun"], { encoding: "utf8", env }).trim() || undefined; tried.push("which bun"); } catch { tried.push("which bun"); }
  }
  if (!found) throw new Error(`bun not found; tried: ${tried.join(", ")}`);
  if (env === process.env) cached = found;
  return found;
}

/** Card file relative to <vault>/Contacts: accepts absolute, vault-relative "Contacts/x.md" and bare names. */
export function cardRel(vault, f) {
  const contacts = resolve(vault, "Contacts");
  if (isAbsolute(f)) {
    const r = resolve(f);
    return r.startsWith(contacts + sep) ? r.slice(contacts.length + 1) : r;
  }
  return f.replace(/^(\.\/)?Contacts\//, "");
}

/** Full path of a card file for reading. */
export function cardPath(vault, f) {
  const rel = cardRel(vault, f);
  return isAbsolute(rel) ? rel : join(vault, "Contacts", rel);
}

if (process.argv[2] === "--self-check") {
  const assert = (c, m) => { if (!c) { console.error("FAIL " + m); process.exit(1); } };
  const V = "/v/Vault";
  assert(cardPath(V, "/v/Vault/Contacts/@ Eren S.md") === "/v/Vault/Contacts/@ Eren S.md", "absolute");
  assert(cardPath(V, "Contacts/@ Eren S.md") === "/v/Vault/Contacts/@ Eren S.md", "vault-relative");
  assert(cardPath(V, "@ Eren S.md") === "/v/Vault/Contacts/@ Eren S.md", "bare");
  assert(cardRel(V, "/v/Vault/Contacts/a.md") === "a.md", "rel of absolute");
  assert(bunCandidates({ BUN: "/x/bun" }, "/h")[0] === "/x/bun", "BUN first");
  assert(bunCandidates({}, "/h")[0] === "/h/.bun/bin/bun", "home second");
  console.log("rolodex-env self-check ok");
}

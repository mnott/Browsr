/**
 * browsr fetch-text — batch page-text reader.
 *
 * Reads a list of URLs (one per line), opens each in a NEW BACKGROUND tab
 * (active:false — the user's foreground is never touched), waits for the load
 * to settle, reads page_text and closes the tab again — always, even when a
 * step fails. Requests to the same host are paced (per-host delay, matched by
 * domain suffix) so a site is not hammered. Login walls / CAPTCHAs stop the
 * run for that host only; a dead bridge (NotConnectedError) stops the whole
 * run but keeps every line written so far — the output file is appended
 * incrementally, so a crash never loses collected results.
 */

import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { NotConnectedError } from "./bridge-client.js";

/** Page text is truncated to this many characters per result line. */
export const MAX_TEXT_CHARS = 20_000;
/** Default per-URL load timeout (ms). */
export const DEFAULT_TIMEOUT_MS = 30_000;
/** Default pacing when --pace is not given: linkedin.com 10s, everything else 3s. */
export const DEFAULT_PACE_SPEC = "linkedin.com=10000,default=3000";

export interface FetchTextOptions {
  /** Input file: one URL per line; blank and #-prefixed lines are skipped. */
  in: string;
  /** Output file: one JSON line per URL, appended incrementally. */
  out: string;
  /** Process at most this many URLs. */
  max?: number;
  /** Pacing spec: "host=ms,host=ms,default=ms" (suffix-matched). */
  pace?: string;
  /** Per-URL load timeout in ms (default 30000). */
  timeoutMs?: number;
}

export interface FetchTextResult {
  url: string;
  finalUrl: string;
  ok: boolean;
  error?: string;
  title: string;
  text: string;
}

/** Minimal client surface runFetchText needs — BridgeClient satisfies it. */
export interface FetchTextClient {
  send(command: string, params?: Record<string, unknown>): Promise<unknown>;
}

/** Injectable timing/IO so tests run instantly and deterministically. */
export interface FetchTextDeps {
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  appendLine: (line: string) => void;
  /** list_tabs polling interval while waiting for a load. */
  pollIntervalMs: number;
  /** Extra short settle wait after status "complete". */
  settleMs: number;
}

export interface FetchTextRunResult {
  results: FetchTextResult[];
  /** True when a NotConnectedError ended the run early. */
  stopped: boolean;
  error?: string;
}

export const FETCH_TEXT_USAGE = `browsr fetch-text — read page text from a list of URLs in background tabs

Usage:
  browsr fetch-text --in <urls.txt> --out <results.jsonl> [--max N]
                    [--pace linkedin.com=10000,default=3000] [--timeout 30000]

Options:
  --in <file>       input file, one URL per line (blank and #-lines skipped)
  --out <file>      JSONL output, one line per URL, appended incrementally
  --max <n>         process at most n URLs
  --pace <spec>     per-host delay before each request, comma-separated
                    host=ms pairs; host matches by suffix (linkedin.com also
                    matches www.linkedin.com); "default=ms" is the fallback
                    (default: ${DEFAULT_PACE_SPEC})
  --timeout <ms>    per-URL load timeout (default ${DEFAULT_TIMEOUT_MS})

Each result line: {"url","finalUrl","ok","error"?,"title","text"} — text is
truncated to the first ${MAX_TEXT_CHARS} characters. Login walls and CAPTCHAs
are reported as ok:false,error:"login-wall" and stop that host for the rest
of the run (remaining URLs of that host: ok:false,error:"host-stopped").
Other tabs are never touched; every opened tab is closed again.`;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** Parses "host=ms,host=ms,default=ms" into a map; empty spec = defaults. */
export function parsePace(spec: string | undefined): Map<string, number> {
  const map = new Map<string, number>();
  const src = spec === undefined || spec.trim() === "" ? DEFAULT_PACE_SPEC : spec;
  for (const part of src.split(",")) {
    const entry = part.trim();
    if (entry === "") continue;
    const eq = entry.lastIndexOf("=");
    if (eq <= 0) throw new Error(`invalid --pace entry "${entry}" (expected host=ms)`);
    const host = entry.slice(0, eq).trim().toLowerCase();
    const ms = Number(entry.slice(eq + 1).trim());
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error(`invalid --pace delay for "${host}": "${entry.slice(eq + 1).trim()}"`);
    }
    map.set(host, ms);
  }
  if (map.size === 0) throw new Error("--pace is empty");
  return map;
}

/**
 * Delay for a host: longest suffix match wins ("linkedin.com" matches
 * "www.linkedin.com"), "default" is the fallback, 0 when nothing matches.
 */
export function paceDelayMs(pace: Map<string, number>, host: string): number {
  let bestKey = "";
  let bestMs: number | undefined;
  for (const [key, ms] of pace) {
    if ((host === key || host.endsWith(`.${key}`)) && key.length > bestKey.length) {
      bestKey = key;
      bestMs = ms;
    }
  }
  if (bestMs !== undefined) return bestMs;
  return pace.get("default") ?? 0;
}

/** Lowercase hostname of a URL, or "" when it does not parse. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** Reads the input file: one URL per line, blank and #-prefixed lines skipped. */
export function readUrls(path: string): string[] {
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

/**
 * Own argument parser for `browsr fetch-text` — the generic parseOptions in
 * cli.ts only knows install/uninstall flags, so fetch-text parses its own.
 * Throws with a user-facing message on bad input.
 */
export function parseFetchTextArgs(argv: string[]): FetchTextOptions & { help?: boolean } {
  let inPath: string | undefined;
  let outPath: string | undefined;
  let max: number | undefined;
  let pace: string | undefined;
  let timeoutMs: number | undefined;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--in") inPath = argv[++i];
    else if (a === "--out") outPath = argv[++i];
    else if (a === "--max") max = Number(argv[++i]);
    else if (a === "--pace") pace = argv[++i];
    else if (a === "--timeout") timeoutMs = Number(argv[++i]);
    else if (a === "-h" || a === "--help") help = true;
    else if (a === "fetch-text") continue; // main() may pass the command through
    else throw new Error(`unknown option: ${a}`);
  }
  if (help) return { in: "", out: "", help: true };
  if (inPath === undefined || inPath === "") throw new Error("--in <urls.txt> is required");
  if (outPath === undefined || outPath === "") throw new Error("--out <results.jsonl> is required");
  if (max !== undefined && (!Number.isInteger(max) || max < 1)) {
    throw new Error(`--max must be a positive integer (got "${max}")`);
  }
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error(`--timeout must be a positive number of ms (got "${timeoutMs}")`);
  }
  parsePace(pace); // validate early — a bad spec must fail before any tab opens
  return { in: inPath, out: outPath, max, pace, timeoutMs };
}

// ---------------------------------------------------------------------------
// Login wall / CAPTCHA detection
// ---------------------------------------------------------------------------

/**
 * True when the page is a login wall or CAPTCHA rather than real content:
 * a linkedin authwall/login/checkpoint URL, a security-check/CAPTCHA text,
 * or the classic "Sign in to view" / "Join LinkedIn" wall.
 */
export function detectLoginWall(finalUrl: string, text: string): boolean {
  if (/linkedin\.com\/(authwall|login|checkpoint|uas\/login)/i.test(finalUrl)) return true;
  const t = text.toLowerCase();
  if (/let's do a quick security check|verify you are human|captcha/.test(t)) return true;
  if (t.includes("sign in to view") && /authwall|join linkedin|sign in/.test(t)) return true;
  if (t.includes("join linkedin") && t.includes("sign in")) return true;
  return false;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

function truncate(text: string): string {
  return text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text;
}

/** True for bridge-unreachable errors (instance OR mock with the same name). */
export function isNotConnectedError(e: unknown): boolean {
  return e instanceof NotConnectedError || (e as Error | undefined)?.name === "NotConnectedError";
}

interface Appender {
  appendLine: (line: string) => void;
  close: () => void;
}

/** Opens the output file once (truncating) and appends one line per call. */
function makeAppender(outPath: string): Appender {
  const fd = openSync(outPath, "w");
  return {
    appendLine: (line: string) => {
      writeSync(fd, line + "\n");
    },
    close: () => {
      try {
        closeSync(fd);
      } catch {
        /* already gone */
      }
    },
  };
}

/**
 * Polls list_tabs until the tab reports status "complete" (or the timeout
 * expires), then waits one extra short settle delay. Returns true when the
 * load completed. An extension without a status field simply times out and
 * the caller reads whatever text is there.
 */
async function waitForLoad(
  client: FetchTextClient,
  tabId: number,
  timeoutMs: number,
  d: FetchTextDeps
): Promise<boolean> {
  const deadline = d.now() + timeoutMs;
  for (;;) {
    const tabs = await client.send("list_tabs");
    const list = Array.isArray(tabs) ? (tabs as Array<Record<string, unknown>>) : [];
    const tab = list.find((t) => t && Number(t.id) === tabId);
    if (tab && tab.status === "complete") {
      await d.sleep(d.settleMs); // short extra settle wait
      return true;
    }
    if (d.now() >= deadline) return false;
    await d.sleep(d.pollIntervalMs);
  }
}

export async function runFetchText(
  opts: FetchTextOptions,
  client: FetchTextClient,
  deps: Partial<FetchTextDeps> = {}
): Promise<FetchTextRunResult> {
  const ownAppender = deps.appendLine === undefined ? makeAppender(opts.out) : null;
  const d: FetchTextDeps = {
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    appendLine: deps.appendLine ?? ((line: string) => ownAppender!.appendLine(line)),
    pollIntervalMs: 500,
    settleMs: 750,
    ...deps,
  };

  const pace = parsePace(opts.pace);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let urls = readUrls(opts.in);
  if (opts.max !== undefined) urls = urls.slice(0, opts.max);

  const results: FetchTextResult[] = [];
  const stoppedHosts = new Set<string>();
  const lastRequestAt = new Map<string, number>();
  let stopped = false;
  let error: string | undefined;

  const push = (r: FetchTextResult): void => {
    results.push(r);
    d.appendLine(JSON.stringify(r));
  };

  try {
    for (const url of urls) {
      const host = hostOf(url);

      // Host stopped earlier by a login wall — skip without opening a tab.
      if (host !== "" && stoppedHosts.has(host)) {
        push({ url, finalUrl: url, ok: false, error: "host-stopped", title: "", text: "" });
        continue;
      }

      // Pacing: wait out the per-host delay since the last request to it.
      const delay = paceDelayMs(pace, host);
      const last = lastRequestAt.get(host);
      if (last !== undefined) {
        const waitMs = last + delay - d.now();
        if (waitMs > 0) await d.sleep(waitMs);
      }
      lastRequestAt.set(host, d.now());

      let tabId: number | null = null;
      try {
        const opened = (await client.send("open_tab", { url, active: false })) as { id?: unknown };
        tabId = Number(opened?.id);
        if (!Number.isFinite(tabId)) throw new Error("open_tab returned no tab id");
        await waitForLoad(client, tabId, timeoutMs, d);
        const page = (await client.send("page_text", { tabId })) as {
          text?: unknown;
          title?: unknown;
          url?: unknown;
        };
        const text = String(page?.text ?? "");
        const finalUrl = String(page?.url ?? url);
        const title = String(page?.title ?? "");
        if (detectLoginWall(finalUrl, text)) {
          stoppedHosts.add(host);
          push({ url, finalUrl, ok: false, error: "login-wall", title, text: truncate(text) });
          continue;
        }
        push({ url, finalUrl, ok: true, title, text: truncate(text) });
      } catch (e: unknown) {
        if (isNotConnectedError(e)) {
          stopped = true;
          error = (e as Error).message ?? String(e);
          break;
        }
        push({ url, finalUrl: url, ok: false, error: (e as Error).message ?? String(e), title: "", text: "" });
      } finally {
        // ALWAYS close the tab we opened — even on error, even on a wall.
        if (tabId !== null && Number.isFinite(tabId)) {
          try {
            await client.send("close_tab", { tabId });
          } catch (e: unknown) {
            if (isNotConnectedError(e) && !stopped) {
              stopped = true;
              error = (e as Error).message ?? String(e);
            }
          }
        }
      }
    }
  } finally {
    ownAppender?.close();
  }

  return { results, stopped, error };
}
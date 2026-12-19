/**
 * Tests for `browsr fetch-text` — mocked bridge client, injected sleep/clock
 * so every test runs instantly and deterministically.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotConnectedError } from "./bridge-client.js";
import {
  DEFAULT_PACE_SPEC,
  MAX_TEXT_CHARS,
  detectLoginWall,
  hostOf,
  paceDelayMs,
  parseFetchTextArgs,
  parsePace,
  readUrls,
  runFetchText,
  type FetchTextClient,
} from "./fetch-text.js";

// --- mocked bridge client ---------------------------------------------------

interface Call {
  command: string;
  params: Record<string, unknown>;
}

class MockClient implements FetchTextClient {
  calls: Call[] = [];
  /** tabId -> url it was opened with. */
  openUrls = new Map<number, string>();
  private open = new Set<number>();
  private nextId = 100;
  /** Override page_text behaviour; may throw. Receives the tab's url. */
  pageTextImpl: ((url: string) => unknown) | null = null;
  /** Override open_tab behaviour; may throw. */
  openTabImpl: ((url: string) => unknown) | null = null;
  /** Status list_tabs reports for open tabs. */
  status = "complete";

  async send(command: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.calls.push({ command, params });
    switch (command) {
      case "open_tab": {
        const url = String(params.url);
        const r = (this.openTabImpl ? this.openTabImpl(url) : { id: this.nextId++, windowId: 1 }) as {
          id?: unknown;
        };
        const id = Number(r.id);
        this.open.add(id);
        this.openUrls.set(id, url);
        return r;
      }
      case "list_tabs":
        return [...this.open].map((id) => ({
          id,
          title: "t",
          url: this.openUrls.get(id) ?? "",
          active: false,
          windowId: 1,
          status: this.status,
        }));
      case "page_text": {
        const url = this.openUrls.get(Number(params.tabId)) ?? "";
        return this.pageTextImpl ? this.pageTextImpl(url) : { text: "hello", title: "T", url };
      }
      case "close_tab": {
        this.open.delete(Number(params.tabId));
        return { closed: true };
      }
      default:
        throw new Error(`unexpected command: ${command}`);
    }
  }

  /** Commands issued, for assertions. */
  commands(): string[] {
    return this.calls.map((c) => c.command);
  }
}

// --- injected clock / sleep / output ----------------------------------------

function makeDeps() {
  let now = 0;
  const sleeps: number[] = [];
  const lines: string[] = [];
  return {
    sleeps,
    lines,
    deps: {
      sleep: async (ms: number) => {
        sleeps.push(ms);
        now += ms;
      },
      now: () => now,
      appendLine: (line: string) => lines.push(line),
      pollIntervalMs: 10,
      settleMs: 750,
    },
  };
}

// --- fixtures ------------------------------------------------------------------

let dir: string;
let inFile: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fetch-text-test-"));
  inFile = join(dir, "urls.txt");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeUrls(urls: string[]): string {
  writeFileSync(inFile, urls.join("\n") + "\n", "utf8");
  return inFile;
}

function parsedLines(lines: string[]): Array<Record<string, unknown>> {
  return lines.map((l) => JSON.parse(l));
}

// --- parsing -------------------------------------------------------------------

describe("parsePace / paceDelayMs", () => {
  it("defaults to linkedin.com=10000, default=3000", () => {
    const pace = parsePace(undefined);
    expect(pace.get("linkedin.com")).toBe(10000);
    expect(pace.get("default")).toBe(3000);
    expect(DEFAULT_PACE_SPEC).toBe("linkedin.com=10000,default=3000");
  });

  it("--pace overrides", () => {
    const pace = parsePace("example.com=500,default=10");
    expect(paceDelayMs(pace, "example.com")).toBe(500);
    expect(paceDelayMs(pace, "other.org")).toBe(10);
  });

  it("matches hosts by suffix", () => {
    const pace = parsePace("linkedin.com=10000,default=3000");
    expect(paceDelayMs(pace, "www.linkedin.com")).toBe(10000);
    expect(paceDelayMs(pace, "linkedin.com.evil.net")).toBe(3000); // not a suffix match
    expect(paceDelayMs(pace, "example.com")).toBe(3000);
  });

  it("rejects malformed entries", () => {
    expect(() => parsePace("nodelay")).toThrow();
    expect(() => parsePace("host=abc")).toThrow();
    expect(() => parsePace("")).not.toThrow(); // empty → defaults
  });
});

describe("parseFetchTextArgs", () => {
  it("requires --in and --out", () => {
    expect(() => parseFetchTextArgs([])).toThrow(/--in/);
    expect(() => parseFetchTextArgs(["--in", "a"])).toThrow(/--out/);
  });
  it("parses the full flag set and rejects unknown flags", () => {
    const o = parseFetchTextArgs([
      "fetch-text", "--in", "u.txt", "--out", "r.jsonl", "--max", "5",
      "--pace", "a.com=1", "--timeout", "1000",
    ]);
    expect(o).toMatchObject({ in: "u.txt", out: "r.jsonl", max: 5, pace: "a.com=1", timeoutMs: 1000 });
    expect(() => parseFetchTextArgs(["--in", "u", "--out", "o", "--bogus"])).toThrow(/unknown option/);
    expect(() => parseFetchTextArgs(["--in", "u", "--out", "o", "--max", "0"])).toThrow(/--max/);
    expect(parseFetchTextArgs(["--help"]).help).toBe(true);
  });
});

describe("readUrls / hostOf / detectLoginWall", () => {
  it("skips blank and #-prefixed lines", () => {
    const f = join(dir, "u.txt");
    writeFileSync(f, "https://a.com/\n\n# comment\n  \nhttps://b.com/\n");
    expect(readUrls(f)).toEqual(["https://a.com/", "https://b.com/"]);
  });
  it("hostOf extracts the hostname", () => {
    expect(hostOf("https://www.LinkEdIn.com/in/x")).toBe("www.linkedin.com");
    expect(hostOf("not a url")).toBe("");
  });
  it("detects linkedin authwall urls, sign-in walls and captchas", () => {
    expect(detectLoginWall("https://www.linkedin.com/authwall?x", "whatever")).toBe(true);
    expect(detectLoginWall("https://www.linkedin.com/checkpoint/x", "")).toBe(true);
    expect(detectLoginWall("https://x.com/", "Sign in to view this page. Join LinkedIn")).toBe(true);
    expect(detectLoginWall("https://x.com/", "Let's do a quick security check")).toBe(true);
    expect(detectLoginWall("https://x.com/", "Please verify you are human")).toBe(true);
    expect(detectLoginWall("https://example.com/", "Real article content")).toBe(false);
  });
});

// --- the run --------------------------------------------------------------------

describe("runFetchText", () => {
  it("opens background tabs (active:false), reads, always closes; output format + 20000 truncation", async () => {
    const long = "x".repeat(MAX_TEXT_CHARS + 50);
    const client = new MockClient();
    client.pageTextImpl = () => ({ text: long, title: "Big", url: "https://example.com/final" });
    const { deps, lines } = makeDeps();
    writeUrls(["https://example.com/a", "https://example.com/b"]);

    const run = await runFetchText({ in: inFile, out: join(dir, "out.jsonl") }, client, deps);

    const opens = client.calls.filter((c) => c.command === "open_tab");
    expect(opens.map((c) => c.params.active)).toEqual([false, false]);
    expect(client.commands()).toEqual([
      "open_tab", "list_tabs", "page_text", "close_tab",
      "open_tab", "list_tabs", "page_text", "close_tab",
    ]);
    expect(client.open.size).toBe(0); // everything closed

    const rows = parsedLines(lines);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      url: "https://example.com/a",
      finalUrl: "https://example.com/final",
      ok: true,
      title: "Big",
      text: long.slice(0, MAX_TEXT_CHARS),
    });
    expect(String(rows[0]!.text)).toHaveLength(MAX_TEXT_CHARS);
    expect(run.results).toHaveLength(2);
    expect(run.stopped).toBe(false);
  });

  it("closes the tab even when page_text fails, and continues with the next URL", async () => {
    const client = new MockClient();
    client.pageTextImpl = (url) => {
      if (url.endsWith("/bad")) throw new Error("boom");
      return { text: "ok", title: "T", url };
    };
    const { deps, lines } = makeDeps();
    writeUrls(["https://example.com/bad", "https://example.com/good"]);

    const run = await runFetchText({ in: inFile, out: join(dir, "out.jsonl") }, client, deps);

    const closes = client.calls.filter((c) => c.command === "close_tab");
    expect(closes).toHaveLength(2);
    const rows = parsedLines(lines);
    expect(rows[0]).toMatchObject({ url: "https://example.com/bad", ok: false, error: "boom" });
    expect(rows[1]).toMatchObject({ url: "https://example.com/good", ok: true });
    expect(run.stopped).toBe(false);
  });

  it("paces per host: waits the per-host delay since the last request to that host", async () => {
    const client = new MockClient();
    const { deps, sleeps } = makeDeps();
    writeUrls([
      "https://example.com/1",
      "https://www.linkedin.com/in/a", // first linkedin request: no wait
      "https://example.com/2",
      "https://www.linkedin.com/in/b", // 10000ms since last linkedin request
      "https://example.com/3", // 3000ms since last example request
    ]);

    await runFetchText({ in: inFile, out: join(dir, "out.jsonl") }, client, {
      ...deps,
      settleMs: 0, // keep the sleeps array about pacing only
    });

    // One settle sleep (0ms) per URL plus the pacing waits. The linkedin
    // wait is 7000, not 10000: the 3000ms example.com wait already advanced
    // the fake clock past part of the 10000ms per-host pace.
    const pacing = sleeps.filter((ms) => ms > 0);
    expect(pacing).toEqual([3000, 7000]);
  });

  it("login wall stops only that host; other hosts continue", async () => {
    const client = new MockClient();
    client.pageTextImpl = (url) => {
      if (url.includes("linkedin.com")) {
        return { text: "Join LinkedIn — Sign in to view", title: "LinkedIn", url: "https://www.linkedin.com/authwall?x" };
      }
      return { text: "article", title: "E", url };
    };
    const { deps, lines } = makeDeps();
    writeUrls([
      "https://www.linkedin.com/in/a",
      "https://www.linkedin.com/in/b", // same host → host-stopped, no tab
      "https://example.com/ok", // other host continues
    ]);

    const run = await runFetchText({ in: inFile, out: join(dir, "out.jsonl") }, client, deps);

    const opens = client.calls.filter((c) => c.command === "open_tab");
    expect(opens).toHaveLength(2); // linkedin #2 never opened a tab
    const rows = parsedLines(lines);
    expect(rows[0]).toMatchObject({ url: "https://www.linkedin.com/in/a", ok: false, error: "login-wall" });
    expect(rows[1]).toMatchObject({ url: "https://www.linkedin.com/in/b", ok: false, error: "host-stopped" });
    expect(rows[2]).toMatchObject({ url: "https://example.com/ok", ok: true });
    expect(run.stopped).toBe(false);
  });

  it("--max caps the number of URLs processed", async () => {
    const client = new MockClient();
    const { deps, lines } = makeDeps();
    writeUrls(["https://a.com/1", "https://a.com/2", "https://a.com/3"]);

    const run = await runFetchText({ in: inFile, out: join(dir, "out.jsonl"), max: 2 }, client, deps);

    expect(client.calls.filter((c) => c.command === "open_tab")).toHaveLength(2);
    expect(run.results).toHaveLength(2);
    expect(lines).toHaveLength(2);
  });

  it("NotConnectedError stops the run early and keeps the lines written so far", async () => {
    const client = new MockClient();
    let n = 0;
    client.openTabImpl = (url) => {
      n++;
      if (n === 2) throw new NotConnectedError();
      return { id: 200 + n, windowId: 1 };
    };
    const { deps, lines } = makeDeps();
    writeUrls(["https://a.com/1", "https://a.com/2", "https://a.com/3"]);

    const run = await runFetchText({ in: inFile, out: join(dir, "out.jsonl") }, client, deps);

    expect(run.stopped).toBe(true);
    expect(run.error).toContain("not connected");
    expect(run.results).toHaveLength(1);
    expect(lines).toHaveLength(1); // the first result survived
    expect(parsedLines(lines)[0]).toMatchObject({ url: "https://a.com/1", ok: true });
    expect(client.commands().filter((c) => c === "open_tab")).toHaveLength(2); // third URL untouched
  });

  it("NotConnectedError while reading also stops the run (tab still closed attempt)", async () => {
    const client = new MockClient();
    client.pageTextImpl = () => {
      throw new NotConnectedError();
    };
    const { deps, lines } = makeDeps();
    writeUrls(["https://a.com/1"]);

    const run = await runFetchText({ in: inFile, out: join(dir, "out.jsonl") }, client, deps);

    expect(run.stopped).toBe(true);
    expect(lines).toHaveLength(0);
    expect(client.commands()).toContain("close_tab"); // finally still runs
  });

  it("waits for status complete, then a settle wait; times out gracefully when never complete", async () => {
    const client = new MockClient();
    client.status = "loading"; // never completes
    const { deps, sleeps } = makeDeps();
    writeUrls(["https://a.com/1"]);

    const run = await runFetchText(
      { in: inFile, out: join(dir, "out.jsonl"), timeoutMs: 100 },
      client,
      deps
    );

    // Polls at pollIntervalMs until the fake clock passes the 100ms deadline.
    expect(sleeps.filter((ms) => ms === 10)).toHaveLength(10);
    expect(client.commands()).toContain("page_text"); // read anyway after timeout
    expect(run.results[0]).toMatchObject({ ok: true });
  });
});
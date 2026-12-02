import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
// @ts-expect-error plain mjs script module
import * as w from "../scripts/linkedin-whatsnew-parse.mjs";

const now = new Date(Date.UTC(2026, 11, 2));
const signedOut = { text: "Sign in\nEmail\nPassword\nJoin LinkedIn", url: "https://www.linkedin.com/authwall" };

describe("linkedin whats-new parsers", () => {
  it("parses connections with absolute and relative dates", () => {
    const r = w.parseConnections("Ann Example\nEngineer\nConnected on December 1, 2026\nMessage\nBob Sample\nConnected 3 days ago", now);
    expect(r).toEqual([{ name: "Ann Example", when: "2026-12-01" }, { name: "Bob Sample", when: "2026-11-29" }]);
  });
  it("lists invitations without producing actions", () => {
    const r = w.parseInvitations("Invitations\nCy Test\nFounder\nIgnore\nAccept");
    expect(r).toEqual([{ name: "Cy Test", headline: "Founder" }]);
    expect(JSON.stringify(r)).not.toMatch(/accept|click|ignore/i);
  });
  it("parses message threads, skipping own messages", () => {
    const r = w.parseThreads("Ann Example\n11:42 AM\nHello\nBob Sample\nNov 28\nYou: ok", now);
    expect(r).toEqual([{ name: "Ann Example", when: "2026-12-02", snippet: "Hello" }]);
  });
  it("signed-out and guard text stop the pass", () => {
    expect(w.guardCheck(signedOut)).toBe("signedOut");
    expect(w.guardCheck("We noticed some unusual activity")).toBe("guard");
    expect(w.guardCheck("Ann Example\nConnected 1 day ago")).toBeNull();
  });
  it("history lines are capped and idempotent", () => {
    const line = w.messageLine("2026-12-02", "y".repeat(300));
    expect(line).toHaveLength("LinkedIn message 2026-12-02: ".length + 120);
    expect(w.lineHash("Ann Example", line)).toBe(w.lineHash("ann example", line));
    const b = w.addHistoryLine("---\nname: A\n---\n## History\n- old\n", line);
    expect(w.addHistoryLine(b, line)).toBe(b);
  });
  it("script is read-only: only whitelisted bridge ops", () => {
    const src = readFileSync(new URL("../scripts/linkedin-whatsnew.mjs", import.meta.url), "utf8");
    const ops = [...src.matchAll(/bc\.send\("(\w+)"/g)].map((m) => m[1]);
    expect(ops.length).toBeGreaterThan(0);
    for (const o of ops) expect(["open_tab", "page_text", "snapshot", "dom_attr", "close_tab"]).toContain(o);
  });
});

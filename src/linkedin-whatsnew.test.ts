import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
// @ts-expect-error plain mjs script module
import * as w from "../scripts/linkedin-whatsnew-parse.mjs";

const now = new Date(Date.UTC(2026, 11, 2));
const signedOut = { text: "Sign in\nEmail\nPassword\nJoin LinkedIn", url: "https://www.linkedin.com/authwall" };

describe("snapshot nextStep", () => {
  const base = { maxLoads: 5, emptyScrolls: 0 };
  it("continues on new rows, stops after 2 empty scrolls and at MAX_LOADS", () => {
    expect(w.nextStep({ ...base, loads: 0, rowsBefore: 0, rowsNow: 9 })).toMatchObject({ go: true, emptyScrolls: 0 });
    expect(w.nextStep({ ...base, loads: 1, rowsBefore: 9, rowsNow: 19 })).toMatchObject({ go: true, emptyScrolls: 0 });
    expect(w.nextStep({ ...base, loads: 2, rowsBefore: 19, rowsNow: 19 })).toMatchObject({ go: true, emptyScrolls: 1 });
    expect(w.nextStep({ ...base, loads: 3, rowsBefore: 19, rowsNow: 19, emptyScrolls: 1 }).stop).toMatch(/2 scrolls/);
    expect(w.nextStep({ ...base, loads: 5, rowsBefore: 19, rowsNow: 29 }).stop).toBe("MAX_LOADS 5");
  });
});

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

  it("parses connection rows: name, headline, dedupe by slug, diacritics, csv quoting", () => {
    const text = ["Connections", "2 connections", "Person Alpha", "Role at Example Co", "Connected on December 1, 2026", "Message",
      "Jelena Petrović", 'Head of "Things", Example Co', "Connected 3 days ago", "Message",
      "Person Alpha", "Role at Example Co", "Connected on December 1, 2026"].join("\n");
    const links = [
      { label: "Person Alpha", url: "https://www.linkedin.com/in/person-alpha/" },
      { label: "Jelena Petrović Head of Things", url: "https://www.linkedin.com/in/jelena-petrovic/" },
      { label: "Person Alpha", url: "https://www.linkedin.com/in/person-alpha/" },
    ];
    const rows = w.parseConnectionRows(text, links, now);
    expect(rows).toEqual([
      { name: "Person Alpha", url: "https://www.linkedin.com/in/person-alpha/", headline: "Role at Example Co", connectedOn: "2026-12-01" },
      { name: "Jelena Petrović", url: "https://www.linkedin.com/in/jelena-petrovic/", headline: 'Head of "Things", Example Co', connectedOn: "2026-11-29" },
    ]);
    expect(w.connectionsCsv(rows)).toBe(
      "First Name,Last Name,URL,Email Address,Company,Position,Connected On\n" +
      "Person,Alpha,https://www.linkedin.com/in/person-alpha/,,,Role at Example Co,2026-12-01\n" +
      'Jelena,Petrović,https://www.linkedin.com/in/jelena-petrovic/,,,"Head of ""Things"", Example Co",2026-11-29\n');
  });
  it("profile picture labels are not rows and long headline labels are kept", () => {
    const yaml = '- link "Person Alpha’s profile picture" [ref=s1]\n- link "Person Alpha ' + "Role at Example Co ".repeat(8).trim() + '" [ref=s2]';
    expect(w.profileLinks(yaml, 400).map((l: { ref: string }) => l.ref)).toEqual(["s1", "s2"]);
    expect(w.parseConnectionRows("Person Alpha profile photo\nConnected 1 day ago", [{ label: "Person Alpha’s profile picture", url: "" }], now)).toEqual([]);
  });
});

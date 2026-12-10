import { describe, it, expect } from "vitest";
// @ts-expect-error plain mjs script module
import { parseCard, selectCandidates, retiredSlugs, orderSearch } from "../scripts/rolodex-candidates.mjs";

const card = (fm: string) => parseCard(`---\n${fm}\n---\nbody`);
const mk = (file: string, fm: string) => ({ ...card(fm), file });

const cards = [
  mk("a.md", "name: Aa\ncreated: 2026-11-01"),
  mk("b.md", "name: Bb\nlinkedin: https://www.linkedin.com/in/bb-slug/"),
  mk("c.md", "name: Cc\nlinkedin: https://www.linkedin.com/in/cc-slug/\nexperience:\n  - company: X"),
  mk("d.md", "name: Dd\ncreated: 2025-01-01"),
];

describe("rolodex-enrich candidate selection", () => {
  it("parses linkedin and experience frontmatter", () => {
    expect(cards[1].hasLinkedin).toBe(true);
    expect(cards[1].hasExperience).toBe(false);
    expect(cards[2].hasExperience).toBe(true);
    expect(parseCard("no frontmatter")).toBeNull();
  });
  it("default mode: search unlinked cards, experience pass adds linked-without-experience", () => {
    const r = selectCandidates(cards, {});
    expect(r.search.map((c: { file: string }) => c.file)).toEqual(["a.md", "d.md"]);
    expect(r.extra).toEqual([{ slug: "bb-slug", key: "b.md", card: cards[1] }]);
  });
  it("SINCE filters the search set only when no files are named", () => {
    expect(selectCandidates(cards, { since: "2026-01-01" }).search.map((c: { file: string }) => c.file)).toEqual(["a.md"]);
    expect(selectCandidates(cards, { since: "2026-01-01", explicit: true }).search).toHaveLength(2);
  });
  it("--experience-only: no search set, same experience set", () => {
    const r = selectCandidates(cards, { experienceOnly: true });
    expect(r.search).toEqual([]);
    expect(r.extra).toEqual([{ slug: "bb-slug", key: "b.md", card: cards[1] }]);
  });
  it("retiredSlugs reads scalar and list linkedin_old", () => {
    expect(retiredSlugs("name: X\nlinkedin_old: https://www.linkedin.com/in/Old-One/")).toEqual(["old-one"]);
    expect(retiredSlugs("linkedin_old:\n  - https://www.linkedin.com/in/a-1/\n  - \"https://www.linkedin.com/in/B-2\"\nother: x")).toEqual(["a-1", "b-2"]);
    expect(retiredSlugs("name: X")).toEqual([]);
    expect(card("name: X\nlinkedin_old: https://www.linkedin.com/in/z-9/").retiredSlugs).toEqual(["z-9"]);
  });
});

// @ts-expect-error plain mjs script module
import { makeBridgeRetry, isBridgeDown } from "../scripts/bridge-retry.mjs";

describe("bridge retry", () => {
  // Same loop shape as the scripts: a failed card is re-run after the wait (i--), until the retries are used up.
  async function run(cards: string[], failTimes: Record<string, number>) {
    const logs: string[] = [];
    const br = makeBridgeRetry({ log: (s: string) => logs.push(s) });
    const done: string[] = [];
    const calls: Record<string, number> = {};
    for (let i = 0; i < cards.length; i++) {
      const key = cards[i];
      let again = false;
      try {
        calls[key] = (calls[key] ?? 0) + 1;
        if (calls[key] <= (failTimes[key] ?? 0)) throw new Error("Browsr bridge not connected");
        done.push(key);
      } catch (e: any) {
        if (isBridgeDown(e)) again = br.retry(key);
      }
      if (again) i--;
    }
    br.report();
    return { done, logs, failed: br.failed };
  }
  it("fails once then succeeds: card processed", async () => {
    const r = await run(["a", "b"], { a: 1 });
    expect(r.done).toEqual(["a", "b"]);
    expect(r.failed).toEqual([]);
  });
  it("fails 3 times: listed as bridge-failed, next card continues", async () => {
    const r = await run(["a", "b"], { a: 3 });
    expect(r.done).toEqual(["b"]);
    expect(r.failed).toEqual(["a"]);
    expect(r.logs).toContain("bridge-failed: a");
  });
});

// @ts-expect-error plain mjs script module
import { cardPath, cardRel, bunCandidates } from "../scripts/rolodex-env.mjs";

describe("rolodex-env paths and bun lookup", () => {
  const V = "/v/Vault";
  it("never double-joins card paths", () => {
    const want = "/v/Vault/Contacts/@ Eren S.md";
    expect(cardPath(V, "/v/Vault/Contacts/@ Eren S.md")).toBe(want);
    expect(cardPath(V, "Contacts/@ Eren S.md")).toBe(want);
    expect(cardPath(V, "@ Eren S.md")).toBe(want);
    expect(cardRel(V, "/v/Vault/Contacts/a.md")).toBe("a.md");
  });
  it("bun candidates: env BUN first, then ~/.bun/bin", () => {
    expect(bunCandidates({ BUN: "/x/bun" }, "/h").slice(0, 2)).toEqual(["/x/bun", "/h/.bun/bin/bun"]);
  });
});

describe("orderSearch", () => {
  const today = "2026-12-10";
  const m = (file: string, fm: string) => ({ ...mk(file, fm), out: file });
  const cs = [
    m("a.md", "name: A\ncreated: 2025-01-01"),
    m("c.md", "name: C\ncompany: X\nlast_mail: 2026-11-01\ncreated: 2025-02-01"),
    m("m.md", "name: M\ncompany: Y\ncreated: 2026-12-09"),
    m("t.md", "name: T\ncreated: 2026-12-01"),
  ];
  it("new newest-first, then active, then backlog, with reasons", () => {
    const r = orderSearch(cs, { today });
    expect(r.map((c: { file: string; reason: string }) => `${c.file}:${c.reason}`)).toEqual(["m.md:new", "t.md:new", "c.md:active", "a.md:backlog"]);
  });
  it("no-match retried at most once per 30 days", () => {
    const f = (d: string) => orderSearch(cs, { today, state: { "a.md": d } }).map((c: { file: string }) => c.file);
    expect(f("2026-11-20")).not.toContain("a.md");
    expect(f("2026-11-10")).toContain("a.md");
  });
});

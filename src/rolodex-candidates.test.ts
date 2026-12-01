import { describe, it, expect } from "vitest";
// @ts-expect-error plain mjs script module
import { parseCard, selectCandidates, retiredSlugs } from "../scripts/rolodex-candidates.mjs";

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

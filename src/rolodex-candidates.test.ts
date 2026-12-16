import { describe, it, expect, beforeEach, afterEach } from "vitest";
// @ts-expect-error plain mjs script module
import { historyAddedDate, parseCard, selectCandidates, retiredSlugs, orderSearch } from "../scripts/rolodex-candidates.mjs";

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
  it("refresh: a card with experience is re-crawled only when listed", () => {
    const r = selectCandidates(cards, {});
    expect(r.extra.map((e: { key: string }) => e.key)).toEqual(["b.md"]);
    const withRefresh = selectCandidates(cards, { refresh: new Set(["c.md"]) });
    expect(withRefresh.extra.map((e: { key: string; changed?: boolean }) => `${e.key}${e.changed ? "(changed)" : ""}`)).toEqual(["b.md", "c.md(changed)"]);
    expect(withRefresh.extra[0]).not.toHaveProperty("changed");
    // listed by `out` key too
    const keyed = cards.map((c: { file: string }) => ({ ...c, out: c.file.replace(".md", "-key") }));
    expect(selectCandidates(keyed, { refresh: new Set(["c-key"]) }).extra.map((e: { key: string; changed?: boolean }) => `${e.key}${e.changed ? "(changed)" : ""}`)).toEqual(["b-key", "c-key(changed)"]);
  });
  it("refresh never adds a card without linkedin", () => {
    const r = selectCandidates(cards, { refresh: new Set(["a.md", "d.md"]) });
    expect(r.extra.map((e: { key: string }) => e.key)).toEqual(["b.md"]);
    expect(r.search.map((c: { file: string }) => c.file)).toEqual(["a.md", "d.md"]);
  });
  it("retiredSlugs reads scalar and list linkedin_old", () => {
    expect(retiredSlugs("name: X\nlinkedin_old: https://www.linkedin.com/in/Old-One/")).toEqual(["old-one"]);
    expect(retiredSlugs("linkedin_old:\n  - https://www.linkedin.com/in/a-1/\n  - \"https://www.linkedin.com/in/B-2\"\nother: x")).toEqual(["a-1", "b-2"]);
    expect(retiredSlugs("name: X")).toEqual([]);
    expect(card("name: X\nlinkedin_old: https://www.linkedin.com/in/z-9/").retiredSlugs).toEqual(["z-9"]);
  });
});

// @ts-expect-error plain mjs script module
import { readRefresh, clearRefresh, dropRefreshed, parseRefresh } from "../scripts/rolodex-refresh.mjs";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("_refresh.txt", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "refresh-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const p = () => join(dir, "_refresh.txt");

  it("missing file is an empty set", () => {
    expect(readRefresh(dir)).toEqual([]);
    expect(clearRefresh(dir, "@ A A.md")).toEqual([]);
  });
  it("parses one card per line, blanks dropped", () => {
    writeFileSync(p(), "@ A A.md\n\n@ B B.md\r\n");
    expect(readRefresh(dir)).toEqual(["@ A A.md", "@ B B.md"]);
    expect(parseRefresh("\n")).toEqual([]);
  });
  it("a successful fetch removes only that line, others keep their order", () => {
    writeFileSync(p(), "@ A A.md\n@ B B.md\n@ C C.md\n");
    expect(clearRefresh(dir, "@ B B.md")).toEqual(["@ A A.md", "@ C C.md"]);
    expect(readFileSync(p(), "utf8")).toBe("@ A A.md\n@ C C.md\n");
  });
  it("the file is deleted when the last line goes", () => {
    writeFileSync(p(), "@ B B.md\n");
    expect(clearRefresh(dir, "@ B B.md")).toEqual([]);
    expect(existsSync(p())).toBe(false);
  });
  it("an unknown card leaves the list untouched", () => {
    writeFileSync(p(), "@ A A.md\n");
    expect(clearRefresh(dir, "@ Z Z.md")).toEqual(["@ A A.md"]);
    expect(readFileSync(p(), "utf8")).toBe("@ A A.md\n");
  });
  it("dropRefreshed matches by basename and by out key", () => {
    expect(dropRefreshed("Contacts/@ A A.md\n@ B B.md\n", ["@ A A.md"])).toBe("@ B B.md\n");
    expect(dropRefreshed("@ A A.md\n", ["@ A A.md", "@ B B.md"])).toBe("");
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

import { matchResult, explainMatch } from "../scripts/linkedin-parse.mjs";
describe("matchResult folding", () => {
  const R = (name: string, headline: string, url: string) => ({ name, headline, current: "", url });
  it("folds diacritics, transliteration, middle names, order, markers", () => {
    expect(matchResult({ name: "Mara-Anna Sorescu", company: "Acme" }, [R("Mara Șorescu 🌟 • 2nd", "Dev at Acme Invent", "u")])?.url).toBe("u");
    expect(matchResult({ name: "Mara-Anna Șorescu", company: "Acme" }, [R("Mara Sorescu", "Dev at Acme Invent", "u")])?.url).toBe("u");
    expect(matchResult({ name: "Max Fluekiger", company: "Foo Data" }, [R("Max Flükiger", "Lead at Foo Data Switzerland", "u")])?.url).toBe("u");
    expect(matchResult({ name: "Max Flükiger", company: "Foo Data" }, [R("Max Fluekiger", "x at Foo Data", "u")])?.url).toBe("u");
    expect(matchResult({ name: "Max Strauß", company: "" }, [R("Max Strauss", "", "u")])?.url).toBe("u");
    expect(matchResult({ name: "Max Muster", company: "Foo" }, [R("Muster Max", "at Foo", "u")])?.url).toBe("u");
    expect(matchResult({ name: "Max Muster", company: "Foo" }, [R("Max Muster • 3rd degree connection", "at Foo", "u")])?.url).toBe("u");
  });
  it("folds company variants and & / and", () => {
    const card = { name: "Max Muster", company: "Smith & Jones" };
    const hits = [R("Max Muster", "Dev at Smith and Jones Ltd", "u1"), R("Max Muster", "Dev at Other", "u2")];
    expect(matchResult(card, hits)?.url).toBe("u1");
    expect(matchResult({ name: "Max Muster", company: "Foo Invent" }, [R("Max Muster", "Dev at Foo", "u1"), R("Max Muster", "Dev at Bar", "u2")])?.url).toBe("u1");
  });
  it("single name hit with company in headline is unambiguous", () => {
    const m = matchResult({ name: "Max Muster", company: "Foo" }, [R("Max Muster", "Dev at Foo Switzerland", "u")]);
    expect(m?.url).toBe("u");
    expect(m?.nameOnly).toBeUndefined();
  });
  it("explains rejections", () => {
    const card = { name: "Max Muster", company: "Foo" };
    expect(explainMatch(card, []).reason).toBe("no results");
    expect(explainMatch(card, [R("Other Person", "", "u")]).reason).toBe("name mismatch");
    expect(explainMatch(card, [R("Max Muster", "a", "1"), R("Max Muster", "b", "2")]).reason).toMatch(/^company mismatch|^ambiguous/);
    expect(explainMatch(card, [R("Max Muster", "at Foo", "1"), R("Max Muster", "at Foo", "2")]).reason).toBe("ambiguous 2");
  });
});

describe("wiki-link company and 'new' classification", () => {
  it("strips [[ ]] and alias from company and name", () => {
    expect(card('name: "[[Ann Lee|Ann]]"\ncompany: "[[Capgemini]]"').company).toBe("Capgemini");
    expect(card('name: "[[Ann Lee|Ann]]"\ncompany: "[[Capgemini]]"').name).toBe("Ann");
    expect(card('company: "[[Mdf System|MDF]]"').company).toBe("MDF");
  });
  it("search query carries the plain company", async () => {
    // @ts-expect-error plain mjs script module
    const { searchQueries } = await import("../scripts/linkedin-parse.mjs");
    expect(searchQueries({ name: "Ann Lee", company: "[[Capgemini]]" })[0]).toBe("Ann Lee Capgemini");
  });
  it("old card with recent file timestamp is not new", () => {
    const old = { ...mk("o.md", "name: Oo"), created: "2026-12-09", createdKnown: "" };
    expect(orderSearch([old], { today: "2026-12-10" })[0].reason).toBe("backlog");
    const fresh = { ...mk("n.md", "name: Nn\ncreated: 2026-12-05"), createdKnown: "2026-12-05" };
    expect(orderSearch([fresh], { today: "2026-12-10" })[0].reason).toBe("new");
  });
});

describe("created from History 'added' line", () => {
  const text = "---\nname: Placeholder\ncompany: X\n---\n## History\n- 2026-12-09 added manually\n";
  it("parses the date and ranks the card as new", () => {
    const c = parseCard(text)!;
    expect(c.created).toBe("");
    expect(c.historyAdded).toBe("2026-12-09");
    const r = orderSearch([{ file: "p.md", ...c, createdKnown: c.created || c.historyAdded || "" }], { today: "2026-12-10" });
    expect(r[0].reason).toBe("new");
  });
  it("ignores cards without an added line", () => {
    expect(historyAddedDate("---\nname: A\n---\n- 2026-12-09 met at conf\n")).toBe("");
  });
});

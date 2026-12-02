import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain mjs script module
import { isSignedOut } from "../scripts/linkedin-people.mjs";
// @ts-expect-error plain mjs script module
import { classifyPage, fetchExperience, classifyProfile, checkProfile, retireIfGone } from "../scripts/rolodex-experience.mjs";

const ERR = "Something went wrong\nRefresh the page or try again later.\nTry again\n" + "x".repeat(80);
const REAL = "Jane Doe\nExperience\nEngineer\nExample Corp\n2020 - Present\n" + "x".repeat(60);
const NOEXP = "Jane Doe\nHeadline text here\nExample City\nNo further entries are listed on this profile page.\n" + "x".repeat(20);

const bc = (text: string) => ({
  send: async (m: string) => (m === "open_tab" ? { id: 1 } : m === "page_text" ? { text } : m === "snapshot" ? { yaml: "y" } : {}),
});
const noWait = async () => {};

describe("experience error pages", () => {
  it("classifies pages", () => {
    expect(classifyPage(ERR)).toBe("error");
    expect(classifyPage("")).toBe("error");
    expect(classifyPage(REAL)).toBe("ok");
    expect(classifyPage(NOEXP)).toBe("noexp");
  });
  it("does not save error page, returns error", async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "exp-"));
    const p = fetchExperience(bc(ERR), dir, "jane", noWait);
    await vi.advanceTimersByTimeAsync(30000);
    expect(await p).toBe("error");
    expect(existsSync(join(dir, "jane.txt"))).toBe(false);
    vi.useRealTimers();
  });
  it("error snapshot is treated as absent, moved to _bad, refetched", async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "exp-"));
    writeFileSync(join(dir, "jane.txt"), "#NOEXPERIENCE\n" + ERR);
    writeFileSync(join(dir, "jane.snap.txt"), "y");
    const p = fetchExperience(bc(REAL), dir, "jane", noWait);
    await vi.advanceTimersByTimeAsync(30000);
    expect(await p).toBe("saved");
    expect(readdirSync(join(dir, "_bad")).sort()).toEqual(["jane.snap.txt", "jane.txt"]);
    vi.useRealTimers();
  });
  it("real snapshot is present; real page without experience is noexp", async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "exp-"));
    writeFileSync(join(dir, "a.txt"), REAL);
    writeFileSync(join(dir, "a.snap.txt"), "y");
    expect(await fetchExperience(bc(ERR), dir, "a", noWait)).toBe("present");
    const p = fetchExperience(bc(NOEXP), dir, "b", noWait);
    await vi.advanceTimersByTimeAsync(30000);
    expect(await p).toBe("noexp");
    vi.useRealTimers();
  });
});

const GONE = "This page doesn\u2019t exist\nPlease check your URL or return to LinkedIn home.";
describe("retired profile detection", () => {
  it("classifyProfile gone vs live", () => {
    expect(classifyProfile(GONE)).toBe("gone");
    expect(classifyProfile("Page not found")).toBe("gone");
    expect(classifyProfile(REAL)).toBe("live");
  });
  it("checkProfile opens main page and closes tab", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const mk = (text: string) => ({ send: async (m: string, a: { url?: string }) => { calls.push(m + (a?.url ? ` ${a.url}` : "")); return m === "open_tab" ? { id: 1 } : { text }; } });
    const p = checkProfile(mk(GONE), "jane-x");
    await vi.advanceTimersByTimeAsync(9000);
    expect(await p).toBe("gone");
    expect(calls[0]).toBe("open_tab https://www.linkedin.com/in/jane-x/");
    expect(calls.at(-1)).toBe("close_tab");
    const q = checkProfile(mk(REAL), "jane-x");
    await vi.advanceTimersByTimeAsync(9000);
    expect(await q).toBe("live");
    vi.useRealTimers();
  });
  it("retireIfGone calls retire only when gone", async () => {
    vi.useFakeTimers();
    const retire = vi.fn();
    const a = retireIfGone(bc(GONE), "s", retire);
    await vi.advanceTimersByTimeAsync(9000);
    expect(await a).toBe("gone");
    expect(retire).toHaveBeenCalledTimes(1);
    const b = retireIfGone(bc(REAL), "s", retire);
    await vi.advanceTimersByTimeAsync(9000);
    expect(await b).toBe("live");
    expect(retire).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
  it("fetchExperience still returns error for a live profile with a details error", async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "exp-"));
    const p = fetchExperience(bc(ERR), dir, "jane", noWait);
    await vi.advanceTimersByTimeAsync(30000);
    expect(await p).toBe("error");
    vi.useRealTimers();
  });
});

describe("signed-out session", () => {
  const FORM = "Welcome back\nEmail or phone\nPassword\nSign in\nNew to LinkedIn? Join now";
  it("detects sign-in pages by url and text, not signed-in pages", () => {
    expect(isSignedOut(REAL, "https://www.linkedin.com/in/jane/details/experience/")).toBe(false);
    expect(isSignedOut({ text: NOEXP, url: "https://www.linkedin.com/in/jane/" })).toBe(false);
    expect(isSignedOut("", "https://www.linkedin.com/authwall?trk=x")).toBe(true);
    expect(isSignedOut("", "https://www.linkedin.com/uas/login?session_redirect=%2Fin%2Fjane")).toBe(true);
    expect(isSignedOut("", "https://www.linkedin.com/login")).toBe(true);
    expect(isSignedOut("", "https://www.linkedin.com/checkpoint/challenge/x")).toBe(true);
    expect(isSignedOut(FORM)).toBe(true);
    expect(isSignedOut("Join LinkedIn\nAgree & Join\nAlready on LinkedIn? Sign in")).toBe(true);
  });
  it("fetchExperience throws signedOut and writes nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "exp-"));
    const c = { send: async (m: string) => (m === "open_tab" ? { id: 1 } : m === "page_text" ? { text: ERR, url: "https://www.linkedin.com/authwall?x=1" } : {}) };
    vi.useFakeTimers();
    const assertion = expect(fetchExperience(c, dir, "jane", noWait)).rejects.toMatchObject({ stop: true, signedOut: true });
    await vi.advanceTimersByTimeAsync(10000);
    await assertion;
    vi.useRealTimers();
    expect(readdirSync(dir)).toEqual([]);
  });
  it("checkProfile throws signedOut instead of classifying", async () => {
    const c = { send: async (m: string) => (m === "open_tab" ? { id: 1 } : m === "page_text" ? { text: FORM } : {}) };
    vi.useFakeTimers();
    const assertion = expect(checkProfile(c, "jane")).rejects.toMatchObject({ signedOut: true });
    await vi.advanceTimersByTimeAsync(10000);
    await assertion;
    vi.useRealTimers();
  });
});

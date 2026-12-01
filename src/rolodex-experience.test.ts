import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain mjs script module
import { classifyPage, fetchExperience } from "../scripts/rolodex-experience.mjs";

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

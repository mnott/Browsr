/**
 * Tests for the browsr CLI's install machinery. Everything writes into
 * per-test temp directories — the real Chrome NativeMessagingHosts dir and
 * the real MCP client config are never touched by the suite.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { copyFileSync, cpSync, existsSync, mkdirSync as mkdirSyncSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, realpathSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  EXTENSION_ID_RE,
  HOST_NAME,
  buildHostManifest,
  buildLauncherScript,
  writeHostLauncher,
  launcherNodePath,
  launcherHostPath,
  ensureHostLauncher,
  isWorkerWorktree,
  stableRepoPath,
  writeHostManifest,
  removeHostManifest,
  defaultManifestDir,
  readClaudeConfig,
  writeClaudeConfig,
  applyMcpRegistration,
  removeMcpRegistration,
  mcpEntry,
  RESTART_CHROME_NOTE,
  EXTENSION_LOAD_STEPS,
} from "./cli.js";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "browsr-cli-test-"));
});

/**
 * Runs the CLI from `cwd` with HOME pointed at this test's temp dir. The CLI
 * resolves ~/.claude.json via os.homedir() at call time, so without this the
 * install/uninstall tests would register the browsr MCP entry into the real
 * user config — pointing it at whichever checkout runs the tests (worker
 * worktrees get garbage-collected; 2026-11-29 incident).
 */
function runCli(cwd: string, argv: string[]): { code: number; stdout: string; stderr: string } {
  let stdout = "", stderr = "", code = 0;
  try {
    stdout = execFileSync("node", [join(cwd, "dist/cli.js"), ...argv], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, HOME: tmp },
    });
  } catch (e: any) {
    code = e.status ?? 1;
    stdout = String(e.stdout ?? "");
    stderr = String(e.stderr ?? "");
  }
  return { code, stdout, stderr };
}


/**
 * Builds a throwaway copy of this package at `dir` (dist + package.json +
 * linked node_modules) so the CLI's packageRoot is `dir`, not the checkout
 * running the tests. Keeps worktree detection independent of where tests run.
 */
function makeFakePackage(dir: string): string {
  mkdirSyncSync(join(dir, "src", "host"), { recursive: true });
  cpSync(resolve("dist"), join(dir, "dist"), { recursive: true });
  cpSync(resolve("extension"), join(dir, "extension"), { recursive: true });
  copyFileSync(resolve("package.json"), join(dir, "package.json"));
  copyFileSync(resolve("src/host/host.mjs"), join(dir, "src", "host", "host.mjs"));
  symlinkSync(resolve("node_modules"), join(dir, "node_modules"));
  return realpathSync(dir); // import.meta.url is realpath-based (macOS /tmp is a symlink)
}

/** Chrome's launcher file name, without importing the private constant. */
const LAUNCHER_NAME = "browsr-host-launcher.sh";

// A stand-in for the real host.mjs so writeHostManifest's existence check passes.
function fakeHost(): string {
  const p = join(tmp, "host.mjs");
  writeFileSync(p, "#!/usr/bin/env node\n");
  return p;
}

describe("extension id validation", () => {
  it("accepts exactly 32 alphanumeric characters", () => {
    expect(EXTENSION_ID_RE.test("abcdefghijklmnopqrstuvwxyz012345")).toBe(true);
    expect(EXTENSION_ID_RE.test("ABCDEF0123456789abcdef0123456789")).toBe(true);
  });

  it("rejects short, long, and non-alphanumeric ids", () => {
    expect(EXTENSION_ID_RE.test("abc")).toBe(false);
    expect(EXTENSION_ID_RE.test("a".repeat(33))).toBe(false);
    expect(EXTENSION_ID_RE.test("x".repeat(31) + "-!")).toBe(false);
  });
});

describe("native host manifest", () => {
  it("builds the manifest locked to one extension origin", () => {
    const m = buildHostManifest("abcdefghijklmnopqrstuvwxyz012345", "/x/host.mjs");
    expect(m).toEqual({
      name: HOST_NAME,
      description: expect.any(String),
      path: "/x/host.mjs",
      type: "stdio",
      allowed_origins: ["chrome-extension://abcdefghijklmnopqrstuvwxyz012345/"],
    });
  });

  it("writes the manifest into the dest dir and is idempotent", () => {
    const host = fakeHost();
    const dest = join(tmp, "NativeMessagingHosts");
    const m = buildHostManifest("abcdefghijklmnopqrstuvwxyz012345", host);

    const first = writeHostManifest(dest, m);
    expect(first.changed).toBe(true);
    expect(existsSync(first.path)).toBe(true);
    expect(JSON.parse(readFileSync(first.path, "utf8"))).toEqual(m);
    expect(first.path).toBe(join(dest, `${HOST_NAME}.json`));

    const second = writeHostManifest(dest, m);
    expect(second.changed).toBe(false); // same content, no rewrite noise

    // A different extension id changes the manifest.
    const third = writeHostManifest(dest, buildHostManifest("0123456789abcdef0123456789abcdef", host));
    expect(third.changed).toBe(true);
  });

  it("refuses to write a manifest pointing at a missing host", () => {
    const m = buildHostManifest("abcdefghijklmnopqrstuvwxyz012345", join(tmp, "missing.mjs"));
    expect(() => writeHostManifest(join(tmp, "dest"), m)).toThrow(/host script not found/);
  });

  it("removes the manifest and tolerates a missing one", () => {
    const dest = join(tmp, "NativeMessagingHosts");
    writeHostManifest(dest, buildHostManifest("abcdefghijklmnopqrstuvwxyz012345", fakeHost()));
    expect(removeHostManifest(dest)).toEqual({ path: join(dest, `${HOST_NAME}.json`), removed: true });
    expect(removeHostManifest(dest)).toEqual({ path: join(dest, `${HOST_NAME}.json`), removed: false });
  });

  it("writes an executable launcher pinning the absolute node path", () => {
    const l = writeHostLauncher(join(tmp, "d"), "/opt/node bin/node", "/pkg/host.mjs");
    expect(readFileSync(l, "utf8")).toBe('#!/bin/sh\nexec "/opt/node bin/node" "/pkg/host.mjs" "$@"\n');
    expect(statSync(l).mode & 0o111).not.toBe(0);
    expect(launcherNodePath(l)).toBe("/opt/node bin/node");
  });

  it("defaults to Chrome's user-level NativeMessagingHosts directory", () => {
    expect(defaultManifestDir("/home/u")).toBe(
      join("/home/u", "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts")
    );
    expect(defaultManifestDir("/home/u", "/opt/chrome-root")).toBe(join("/opt/chrome-root", "NativeMessagingHosts"));
  });
});

describe("MCP client registration", () => {
  it("registers under top-level mcpServers and preserves other servers", () => {
    const config: Record<string, any> = { mcpServers: { other: { command: "x" } } };
    const { existed } = applyMcpRegistration(config, mcpEntry("/pkg/dist/index.js"));
    expect(existed).toBe(false);
    expect(config.mcpServers.browsr).toMatchObject({
      type: "stdio",
      command: "node",
      args: ["/pkg/dist/index.js"],
    });
    expect(config.mcpServers.other).toEqual({ command: "x" }); // untouched
  });

  it("creates mcpServers when absent and reports updates", () => {
    const config: Record<string, any> = {};
    applyMcpRegistration(config);
    expect(config.mcpServers.browsr).toBeDefined();
    expect(applyMcpRegistration(config).existed).toBe(true);
  });

  it("writeClaudeConfig backs up before writing", () => {
    const path = join(tmp, "config.json");
    writeFileSync(path, JSON.stringify({ mcpServers: { keep: { command: "k" } } }), "utf8");
    const config = readClaudeConfig(path);
    applyMcpRegistration(config, mcpEntry("/pkg/dist/index.js"));
    writeClaudeConfig(path, config);

    expect(existsSync(path + ".bak-browsr")).toBe(true);
    const after = readClaudeConfig(path);
    expect(after.mcpServers.keep).toEqual({ command: "k" });
    expect(after.mcpServers.browsr.args[0]).toBe("/pkg/dist/index.js");
  });

  it("readClaudeConfig reports invalid JSON loudly instead of clobbering", () => {
    const path = join(tmp, "config.json");
    writeFileSync(path, "{not json", "utf8");
    expect(() => readClaudeConfig(path)).toThrow(/not valid JSON/);
  });

  it("removeMcpRegistration removes only the browsr entry, and drops empty mcpServers", () => {
    const config: Record<string, any> = { mcpServers: { browsr: mcpEntry(), other: { command: "x" } } };
    expect(removeMcpRegistration(config)).toBe(true);
    expect(config.mcpServers).toEqual({ other: { command: "x" } });
    expect(removeMcpRegistration(config)).toBe(false); // already gone

    const lone: Record<string, any> = { mcpServers: { browsr: mcpEntry() } };
    removeMcpRegistration(lone);
    expect(lone.mcpServers).toBeUndefined(); // no empty husk left behind
  });
});

describe("launcher repair and worktree refusal (2026-11-29 incident)", () => {
  it("isWorkerWorktree flags a PAI worker worktree path and a linked checkout", () => {
    expect(isWorkerWorktree("/home/u/.pai/logs/workers/worktrees/20261026-210107-35947")).toBe(true);
    const plain = join(tmp, "plain");
    mkdirSyncSync(plain);
    expect(isWorkerWorktree(plain)).toBe(false); // no .git at all → not a worktree
    const linked = join(tmp, "linked");
    mkdirSyncSync(linked);
    writeFileSync(join(linked, ".git"), "gitdir: /home/u/repo/.git/worktrees/linked\n");
    expect(isWorkerWorktree(linked)).toBe(true); // .git is a file → linked worktree
  });

  it("stableRepoPath resolves a linked checkout to the repository root", () => {
    const linked = join(tmp, "linked");
    mkdirSyncSync(linked);
    const gitDir = join(tmp, "repo", ".git");
    mkdirSyncSync(gitDir, { recursive: true });
    writeFileSync(join(linked, ".git"), `gitdir: ${join(gitDir, "worktrees", "linked")}\n`);
    expect(stableRepoPath(linked)).toBe(join(tmp, "repo"));
  });

  it("ensureHostLauncher rewrites a launcher whose exec target is dead, even when the manifest would be unchanged", () => {
    const dest = join(tmp, "NMH");
    const dead = join(tmp, "deleted-worktree", "src", "host", "host.mjs"); // never created
    const live = fakeHost();
    writeHostLauncher(dest, "/usr/bin/node", dead);
    const { launcher, updatedFrom } = ensureHostLauncher(dest, "/usr/bin/node", live);
    expect(updatedFrom).toBe(dead);
    expect(launcherHostPath(launcher)).toBe(live);
    // Second call: target already correct and exists → no rewrite reported.
    expect(ensureHostLauncher(dest, "/usr/bin/node", live).updatedFrom).toBe(null);
  });

  it("launcherHostPath parses the exec target", () => {
    const l = writeHostLauncher(join(tmp, "d"), "/node", "/pkg/host.mjs");
    expect(launcherHostPath(l)).toBe("/pkg/host.mjs");
    expect(launcherHostPath(join(tmp, "nope"))).toBe(null);
  });

  it("install refuses to run from a PAI worker worktree and names the stable repo", () => {
    const fakePkg = join(tmp, ".pai", "logs", "workers", "worktrees", "20261026-210107-35947");
    mkdirSyncSync(fakePkg, { recursive: true });
    const pkg = makeFakePackage(fakePkg);
    writeFileSync(join(fakePkg, ".git"), "gitdir: /home/u/repo/.git/worktrees/x\n");
    const out = runCli(pkg, ["install", "--extension-id", "abcdefghijklmnopqrstuvwxyz012345"]);
    expect(out.code).toBe(1);
    expect(out.stderr + out.stdout).toMatch(/refusing to install from a PAI worker worktree/);
    expect(out.stderr + out.stdout).toMatch(/--allow-worktree/);
  });

  it("install proceeds with --allow-worktree (escape hatch)", () => {
    const fakePkg = join(tmp, ".pai", "logs", "workers", "worktrees", "20261026-210107-35947");
    mkdirSyncSync(fakePkg, { recursive: true });
    const pkg = makeFakePackage(fakePkg);
    writeFileSync(join(fakePkg, ".git"), "gitdir: /home/u/repo/.git/worktrees/x\n");
    const out = runCli(pkg, [
      "install",
      "--extension-id",
      "abcdefghijklmnopqrstuvwxyz012345",
      "--allow-worktree",
      "--dest",
      join(tmp, "NMH"),
    ]);
    expect(out.code).toBe(0);
    expect(out.stdout).toMatch(/wrote .*com\.browsr\.bridge\.json/);
  });

  it("status flags a launcher whose target file is missing as an error with the fix command", () => {
    const dest = join(tmp, "NMH");
    const dead = join(tmp, "gc-deleted", "host.mjs");
    writeHostLauncher(dest, process.execPath, dead);
    writeHostManifest(dest, buildHostManifest("abcdefghijklmnopqrstuvwxyz012345", join(dest, LAUNCHER_NAME)));
    const out = runCli(".", ["status", "--dest", dest]);
    expect(out.stdout).toMatch(/launcher target is missing/);
    expect(out.stdout).toMatch(/browsr install --extension-id <id>/);
  });

  it("status reports a healthy launcher as ok", () => {
    const dest = join(tmp, "NMH-ok");
    const live = fakeHost();
    writeHostLauncher(dest, process.execPath, live);
    writeHostManifest(dest, buildHostManifest("abcdefghijklmnopqrstuvwxyz012345", join(dest, LAUNCHER_NAME)));
    const out = runCli(".", ["status", "--dest", dest]);
    expect(out.stdout).not.toMatch(/launcher target is missing/);
    expect(out.stdout).toMatch(/launcher node:/);
  });

  it("install with HOME isolation leaves the real ~/.claude.json untouched", () => {
    const realConfig = join(process.env.HOME ?? homedir(), ".claude.json");
    if (!existsSync(realConfig)) return; // nothing to protect on this machine
    const before = readFileSync(realConfig);
    const fakePkg = join(tmp, ".pai", "logs", "workers", "worktrees", "20261026-210107-35947");
    mkdirSyncSync(fakePkg, { recursive: true });
    const pkg = makeFakePackage(fakePkg);
    writeFileSync(join(fakePkg, ".git"), "gitdir: /home/u/repo/.git/worktrees/x\n");
    const out = runCli(pkg, [
      "install",
      "--extension-id",
      "abcdefghijklmnopqrstuvwxyz012345",
      "--allow-worktree",
      "--dest",
      join(tmp, "NMH"),
    ]);
    expect(out.code).toBe(0);
    // The registration must land in the isolated HOME, not the user's real one.
    expect(out.stdout).toContain(join(tmp, ".claude.json"));
    expect(readFileSync(realConfig)).toEqual(before);
  });
});

describe("entry detection through symlinks", () => {
  it("runs main() when started via a symlinked directory", () => {
    const real = makeFakePackage(join(tmp, "pkg"));
    const link = join(tmp, "link");
    symlinkSync(real, link);
    const r = runCli(link, ["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Usage/);
  });
});

describe("install messaging contract", () => {
  it("tells the user to restart Chrome — manifests are read only at startup", () => {
    expect(RESTART_CHROME_NOTE).toMatch(/Restart Chrome/);
    expect(RESTART_CHROME_NOTE).toMatch(/only at startup/i);
    expect(RESTART_CHROME_NOTE).toMatch(/NOT enough/i); // extension reload is not enough
  });

  it("extension steps mention Developer mode, unpacked load, and the stable id", () => {
    expect(EXTENSION_LOAD_STEPS).toMatch(/chrome:\/\/extensions/);
    expect(EXTENSION_LOAD_STEPS).toMatch(/Developer mode/);
    expect(EXTENSION_LOAD_STEPS).toMatch(/Load unpacked/);
    expect(EXTENSION_LOAD_STEPS).toMatch(/extension/);
    expect(EXTENSION_LOAD_STEPS).toMatch(/32 characters/);
    expect(EXTENSION_LOAD_STEPS).toMatch(/allowed_origins/);
  });
});

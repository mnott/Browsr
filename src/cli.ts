#!/usr/bin/env node
/**
 * browsr CLI — install, uninstall and diagnose the browser bridge.
 *
 *   browsr install --extension-id <id>   write the native-host manifest,
 *                                        register the MCP server, print next steps
 *   browsr uninstall                     remove both registrations
 *   browsr status                        show what is registered and where
 *
 * The install target is the end user's machine: the Chrome user-level
 * NativeMessagingHosts directory for the host manifest, and the top-level
 * mcpServers object of ~/.claude.json (or any other MCP client's config) for
 * the server entry. Both writes are idempotent and backed up.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BridgeClient } from "./bridge-client.js";
import {
  FETCH_TEXT_USAGE,
  parseFetchTextArgs,
  runFetchText,
  type FetchTextOptions,
} from "./fetch-text.js";

export const HOST_NAME = "com.browsr.bridge";
const MANIFEST_NAME = `${HOST_NAME}.json`;
const MCP_KEY = "browsr";
const BACKUP_SUFFIX = ".bak-browsr";
const LAUNCHER_NAME = "browsr-host-launcher.sh";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const hostPath = join(packageRoot, "src", "host", "host.mjs");
const serverEntry = join(packageRoot, "dist", "index.js");
const extensionDir = join(packageRoot, "extension");

/**
 * The stable checkout this package should be installed from — the repository
 * root that owns the real git object store. A PAI worker worktree is a linked
 * checkout that gets garbage-collected; registering paths into it silently
 * kills the native host later (2026-11-29 incident).
 */
export function stableRepoPath(root: string = packageRoot): string {
  try {
    const gitdir = readFileSync(join(root, ".git"), "utf8").trim();
    const match = /^gitdir:\s*(.+)$/.exec(gitdir);
    if (!match) return root; // plain repo: this is the stable path
    const gitdirPath = resolve(root, match[1]); // e.g. <repo>/.git/worktrees/<name>
    const commonFile = join(gitdirPath, "commondir");
    if (existsSync(commonFile)) {
      return dirname(resolve(gitdirPath, readFileSync(commonFile, "utf8").trim())); // .git → repo root
    }
    // No commondir: <repo>/.git/worktrees/<name> is three levels below <repo>.
    const idx = gitdirPath.lastIndexOf("/.git/");
    return idx > 0 ? gitdirPath.slice(0, idx) : root;
  } catch {
    return packageRoot; // no git metadata at all — nothing to point at
  }
}

/** True when this package lives inside a disposable PAI worker worktree. */
export function isWorkerWorktree(root: string = packageRoot): boolean {
  if (/\/\.pai[\/]logs[\/]workers[\/]worktrees[\/]/.test(root)) return true;
  try {
    // A linked git worktree has .git as a *file* ("gitdir: …"), not a directory.
    const st = statSync(join(root, ".git"));
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Rewrites the launcher when its exec target differs from `host` or that
 * target no longer exists — the manifest alone can stay "unchanged" while a
 * stale launcher points at a deleted path (2026-11-29 incident). Returns the
 * previous exec target when one was rewritten, else null.
 */
export function ensureHostLauncher(
  manifestDir: string,
  nodePath: string,
  host: string = hostPath
): { launcher: string; updatedFrom: string | null } {
  mkdirSync(manifestDir, { recursive: true });
  const launcher = join(manifestDir, LAUNCHER_NAME);
  let oldTarget: string | null = null;
  if (existsSync(launcher)) {
    const oldHost = launcherHostPath(launcher);
    if (oldHost !== host || !existsSync(host)) {
      oldTarget = oldHost ?? "(unparseable)";
    }
  }
  if (oldTarget === null) {
    // Nothing to rewrite unless the file is missing entirely.
    if (!existsSync(launcher)) writeFileSync(launcher, buildLauncherScript(nodePath, host), { mode: 0o755 });
  } else {
    writeFileSync(launcher, buildLauncherScript(nodePath, host), { mode: 0o755 });
  }
  chmodSync(launcher, 0o755);
  return { launcher, updatedFrom: oldTarget };
}

const c = {
  ok: (s: string) => `\x1b[32m✓\x1b[0m ${s}`,
  bad: (s: string) => `\x1b[31m✗\x1b[0m ${s}`,
  warn: (s: string) => `\x1b[33m!\x1b[0m ${s}`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

/** Unpacked extension ids: 32 alphanumeric characters. */
export const EXTENSION_ID_RE = /^[a-zA-Z0-9]{32}$/;

// ---------------------------------------------------------------------------
// Native host manifest
// ---------------------------------------------------------------------------

/** macOS Chrome's user-level NativeMessagingHosts directory (testable). */
export function defaultManifestDir(home: string = homedir(), chromeDir?: string): string {
  const root = chromeDir ?? join(home, "Library", "Application Support", "Google", "Chrome");
  return join(root, "NativeMessagingHosts");
}

export interface HostManifest {
  name: string;
  description: string;
  path: string;
  type: "stdio";
  allowed_origins: string[];
}

export function buildHostManifest(extensionId: string, host: string = hostPath): HostManifest {
  return {
    name: HOST_NAME,
    description: "browsr — connects Chrome to the browsr MCP server",
    path: host,
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
}

/**
 * Chrome starts native hosts with a minimal PATH (/usr/bin:/bin:...), so the
 * `#!/usr/bin/env node` shebang of host.mjs cannot find node. The launcher pins
 * the absolute node path chosen at install time.
 */
export function buildLauncherScript(nodePath: string, host: string = hostPath): string {
  const q = (v: string) => `"${v.replace(/(["\\$`])/g, "\\$1")}"`;
  return `#!/bin/sh\nexec ${q(nodePath)} ${q(host)} "$@"\n`;
}

/** Writes the launcher next to the manifest; returns its path. */
export function writeHostLauncher(manifestDir: string, nodePath: string, host: string = hostPath): string {
  mkdirSync(manifestDir, { recursive: true });
  const launcher = join(manifestDir, LAUNCHER_NAME);
  writeFileSync(launcher, buildLauncherScript(nodePath, host), { mode: 0o755 });
  chmodSync(launcher, 0o755);
  return launcher;
}

/** The node path a launcher script execs, or null if it cannot be parsed. */
export function launcherNodePath(launcher: string): string | null {
  try {
    return /^exec "((?:[^"\\]|\\.)*)"/m.exec(readFileSync(launcher, "utf8"))?.[1]?.replace(/\\(.)/g, "$1") ?? null;
  } catch {
    return null;
  }
}

/** The host path a launcher script execs (second argument), or null if unparseable. */
export function launcherHostPath(launcher: string): string | null {
  try {
    const m = /^exec "((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)"/m.exec(readFileSync(launcher, "utf8"));
    if (!m) return null;
    return m[2]!.replace(/\\(.)/g, "$1");
  } catch {
    return null;
  }
}

/** Writes (idempotently) the host manifest into `manifestDir`. */
export function writeHostManifest(
  manifestDir: string,
  manifest: HostManifest
): { path: string; changed: boolean } {
  if (!existsSync(manifest.path)) {
    throw new Error(`host script not found: ${manifest.path} — run npm run build / reinstall the package`);
  }
  mkdirSync(manifestDir, { recursive: true });
  chmodSync(manifest.path, 0o755); // Chrome executes it directly
  const manifestPath = join(manifestDir, MANIFEST_NAME);
  const existing = existsSync(manifestPath)
    ? (() => {
        try {
          return JSON.parse(readFileSync(manifestPath, "utf8"));
        } catch {
          return null;
        }
      })()
    : null;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o644 });
  return { path: manifestPath, changed: JSON.stringify(existing) !== JSON.stringify(manifest) };
}

export function removeHostManifest(manifestDir: string): { path: string; removed: boolean } {
  const manifestPath = join(manifestDir, MANIFEST_NAME);
  if (!existsSync(manifestPath)) return { path: manifestPath, removed: false };
  rmSync(manifestPath);
  return { path: manifestPath, removed: true };
}

// ---------------------------------------------------------------------------
// MCP client registration (~/.claude.json and friends)
// ---------------------------------------------------------------------------

export function readClaudeConfig(path: string): Record<string, any> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e: any) {
    throw new Error(`${path} is not valid JSON (${e.message}). Fix or move it, then retry.`);
  }
}

/** Never writes without a backup — a malformed write would cost the user every MCP server they have. */
export function writeClaudeConfig(path: string, config: Record<string, any>): void {
  if (existsSync(path)) copyFileSync(path, path + BACKUP_SUFFIX);
  writeFileSync(path, JSON.stringify(config, null, 2) + "\n", "utf8");
}

export function mcpEntry(command: string = serverEntry): Record<string, unknown> {
  return {
    type: "stdio",
    command: "node",
    args: [command],
    description:
      "Browser control for agents: real Chrome tabs and DOM — snapshot, click, type, read, screenshot.",
  };
}

/** Registers (or updates) the browsr entry under top-level mcpServers. Mutates in place. */
export function applyMcpRegistration(
  config: Record<string, any>,
  entry: Record<string, unknown> = mcpEntry()
): { existed: boolean } {
  if (typeof config.mcpServers !== "object" || config.mcpServers === null) config.mcpServers = {};
  const existed = !!config.mcpServers[MCP_KEY];
  config.mcpServers[MCP_KEY] = entry;
  return { existed };
}

/** Removes only the browsr entry, leaving every other server untouched. Mutates in place. */
export function removeMcpRegistration(config: Record<string, any>): boolean {
  const servers = config.mcpServers;
  if (typeof servers !== "object" || servers === null || !(MCP_KEY in servers)) return false;
  delete servers[MCP_KEY];
  if (Object.keys(servers).length === 0) delete config.mcpServers;
  return true;
}

// ---------------------------------------------------------------------------
// Install / uninstall / status
// ---------------------------------------------------------------------------

/**
 * Everything the user must do outside this CLI after install. Chrome reads
 * native messaging host manifests ONLY at startup — reloading the extension is
 * not enough — so the restart note is a hard requirement, not a nicety.
 */
export const RESTART_CHROME_NOTE =
  "Restart Chrome — it reads native messaging host manifests only at startup.\n" +
  "  Reloading the extension is NOT enough; Chrome must fully quit and start again.";

export const EXTENSION_LOAD_STEPS = [
  "1. Open chrome://extensions in Chrome",
  "2. Enable Developer mode (top right)",
  "3. Click \"Load unpacked\" and select this folder:",
  `     ${extensionDir}`,
  "4. Copy the ID shown on the Browsr card (32 characters) — it is stable for",
  "   this machine and must match the allowed_origins in the host manifest",
  "5. Run:  browsr install --extension-id <that-id>",
].join("\n");

interface CliOptions {
  "extension-id"?: string;
  dest?: string;
  "chrome-dir"?: string;
  uninstall?: boolean;
  "allow-worktree"?: boolean;
}

function parseOptions(argv: string[]): CliOptions {
  const opts: CliOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--extension-id") opts["extension-id"] = argv[++i];
    else if (a === "--dest") opts.dest = argv[++i];
    else if (a === "--chrome-dir") opts["chrome-dir"] = argv[++i];
    else if (a === "--uninstall") opts.uninstall = true;
    else if (a === "--allow-worktree") opts["allow-worktree"] = true;
    else if (a === "--help" || a === "-h") (opts as any).help = true;
    else {
      process.stderr.write(`unknown option: ${a}\n\n`);
      (opts as any).help = true;
    }
  }
  return opts;
}

function manifestDirFor(opts: CliOptions): string {
  if (opts.dest !== undefined) {
    if (!isAbsolute(opts.dest)) fail("--dest needs an absolute directory path");
    return opts.dest;
  }
  return defaultManifestDir(undefined, opts["chrome-dir"]);
}

function fail(message: string): never {
  process.stderr.write(`browsr: ${message}\n`);
  process.exit(1);
}

function claudeJsonPath(): string {
  return join(homedir(), ".claude.json");
}

function install(opts: CliOptions): void {
  console.log(c.bold("Installing browsr"));
  console.log();

  // The registration stores absolute paths into this package. An npx cache is
  // not a stable home for that — clearing the cache would break the
  // registration silently, long after the install appeared to succeed.
  if (/[\\/](_npx|\.npm[\\/]_cacache)[\\/]/.test(packageRoot)) {
    console.log(c.bad("refusing to install from an npx cache directory."));
    console.log(c.dim(`  ${packageRoot}`));
    console.log();
    console.log("  browsr registers an absolute path to itself in the MCP client config, and this");
    console.log("  directory can be cleared at any time, which would break that silently.");
    console.log();
    console.log(c.bold("  Install locally instead:"));
    console.log("    git clone <browsr> && npm install && npm run build && browsr install …");
    process.exit(1);
  }

  // A PAI worker worktree is a disposable linked checkout: it gets garbage-
  // collected and every path registered from it becomes a dangling native-host
  // target (2026-11-29 incident: Chrome could no longer start the host).
  if (isWorkerWorktree(packageRoot) && !opts["allow-worktree"]) {
    console.log(c.bad("refusing to install from a PAI worker worktree."));
    console.log(c.dim(`  ${packageRoot}`));
    console.log();
    console.log("  Worker worktrees are temporary and get garbage-collected; the paths this");
    console.log("  install would register (host manifest, launcher, MCP entry) would point at a");
    console.log("  deleted checkout and Chrome could no longer start the native host.");
    console.log();
    console.log(c.bold("  Install from the stable repository instead:"));
    console.log(`    cd ${stableRepoPath(packageRoot)} && npm run build && browsr install …`);
    console.log();
    console.log(c.dim("  (deliberate tests may override with --allow-worktree)"));
    process.exit(1);
  }

  if (!existsSync(serverEntry)) {
    fail(`dist/index.js is missing — run "npm run build" in ${packageRoot}`);
  }

  const extensionId = opts["extension-id"];
  if (extensionId === undefined) {
    console.log(c.bad("--extension-id is required."));
    console.log();
    console.log("Load the extension first, then re-run install with its ID:");
    console.log();
    console.log(EXTENSION_LOAD_STEPS);
    process.exit(1);
  }
  if (!EXTENSION_ID_RE.test(extensionId)) {
    fail(
      `--extension-id must be exactly 32 alphanumeric characters (got ${extensionId.length}: "${extensionId}")`
    );
  }

  // 1. Native host manifest
  const manifestDir = manifestDirFor(opts);
  if (!existsSync(hostPath)) fail(`host script not found: ${hostPath}`);
  const { launcher, updatedFrom } = ensureHostLauncher(manifestDir, process.execPath);
  const manifest = buildHostManifest(extensionId, launcher);
  const written = writeHostManifest(manifestDir, manifest);
  console.log(
    c.ok(`${written.changed ? "wrote" : "unchanged"} ${written.path}`)
  );
  if (updatedFrom !== null) {
    console.log(c.warn(`launcher updated (was ${updatedFrom})`));
  }
  console.log(c.dim(`  host:           ${manifest.path} (node ${process.execPath})`));
  console.log(c.dim(`  allowed_origins: ${manifest.allowed_origins[0]}`));

  // 2. MCP registration
  const configPath = claudeJsonPath();
  const config = readClaudeConfig(configPath);
  const { existed } = applyMcpRegistration(config);
  writeClaudeConfig(configPath, config);
  console.log(
    c.ok(`${existed ? "updated" : "registered"} "${MCP_KEY}" in ${configPath}`)
  );
  console.log(c.dim(`  entry: node ${serverEntry}`));
  console.log(c.dim(`  backup: ${configPath}${BACKUP_SUFFIX}`));

  console.log();
  console.log(c.bold("Next steps:"));
  console.log();
  console.log(`  ${c.warn("1.")} Load the extension if you have not already:`);
  console.log(c.dim("\n     " + EXTENSION_LOAD_STEPS.split("\n").slice(0, 4).join("\n     ")));
  console.log(`  ${c.warn("2.")} ${RESTART_CHROME_NOTE.split("\n").join("\n     ")}`);
  console.log(`  ${c.warn("3.")} Restart Claude Code (or your MCP client) to pick up the tools.`);
  console.log();
  console.log(c.dim("  The extension and host keep each other alive: the host pings every 20s,"));
  console.log(c.dim("  which resets the extension service worker's idle timer."));
}

function uninstall(opts: CliOptions): void {
  console.log(c.bold("Uninstalling browsr"));
  console.log();

  const configPath = claudeJsonPath();
  const config = readClaudeConfig(configPath);
  const removedRegistration = removeMcpRegistration(config);
  if (removedRegistration) writeClaudeConfig(configPath, config);

  const manifestDir = manifestDirFor(opts);
  const { path: manifestPath, removed } = removeHostManifest(manifestDir);
  rmSync(join(manifestDir, LAUNCHER_NAME), { force: true });

  if (!removedRegistration && !removed) {
    console.log(c.warn("nothing registered — no changes made"));
    return;
  }
  console.log(
    removedRegistration
      ? c.ok(`removed "${MCP_KEY}" from ${configPath}`)
      : c.dim(`"${MCP_KEY}" was not registered in ${configPath}`)
  );
  console.log(
    removed
      ? c.ok(`removed ${manifestPath}`)
      : c.dim(`no host manifest at ${manifestPath}`)
  );
  console.log();
  console.log(`  ${RESTART_CHROME_NOTE}`);
  console.log(`  Restart Claude Code to drop the tools.`);
}

function status(opts: CliOptions): void {
  console.log(c.bold("browsr status"));
  console.log();
  console.log(c.dim(`package:   ${packageRoot}`));
  console.log(c.dim(`extension: ${extensionDir} ${existsSync(extensionDir) ? "(present)" : "(missing)"}`));
  console.log(c.dim(`host name: ${HOST_NAME}`));
  console.log(c.dim(`bridge:    ws://127.0.0.1:${process.env.BROWSR_PORT || 8757} (BROWSR_PORT overrides)`));

  const configPath = claudeJsonPath();
  const servers = (readClaudeConfig(configPath).mcpServers ?? {}) as Record<string, any>;
  const entry = servers[MCP_KEY];
  if (entry) {
    console.log(c.ok(`registered in ${configPath} -> ${(entry.args ?? []).join(" ")}`));
    const target = entry.args?.[0];
    if (target && !existsSync(target)) {
      console.log(c.bad(`  but that path does not exist — run "browsr install" again`));
    }
  } else {
    console.log(c.bad(`not registered — run "browsr install --extension-id <id>"`));
  }

  const manifestPath = join(manifestDirFor(opts), MANIFEST_NAME);
  if (existsSync(manifestPath)) {
    let manifest: any = null;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      /* unreadable — report presence only */
    }
    console.log(c.ok(`host manifest: ${manifestPath}`));
    if (manifest?.allowed_origins) {
      console.log(c.dim(`  allowed_origins: ${manifest.allowed_origins.join(", ")}`));
      const origin = String(manifest.allowed_origins[0] ?? "");
      const id = /chrome-extension:\/\/([a-zA-Z0-9]*)\//.exec(origin)?.[1];
      if (id !== undefined && !EXTENSION_ID_RE.test(id)) {
        console.log(c.warn("  the allowed origin does not look like a 32-char extension id"));
      }
    }
    if (manifest?.path) {
      const hostTarget = launcherHostPath(manifest.path);
      if (hostTarget === null || !existsSync(hostTarget)) {
        // The launcher execs a host file that is gone — Chrome cannot start the
        // bridge at all. Name the fix command explicitly.
        console.log(c.bad(`  launcher target is missing: ${hostTarget ?? manifest.path} — run "browsr install --extension-id <id>" from the stable repository to repair it`));
      } else {
        const node = launcherNodePath(manifest.path);
        if (node === null) {
          console.log(c.warn(`  host is not a browsr launcher — Chrome's minimal PATH may not find node; reinstall`));
        } else {
          console.log(
            existsSync(node)
              ? c.ok(`launcher node: ${node}`)
              : c.bad(`launcher node is gone: ${node} — run "browsr install" again`)
          );
        }
      }
    }
  } else {
    console.log(c.bad(`no host manifest at ${manifestPath} — run "browsr install --extension-id <id>"`));
  }

  const nodeOk = Number(process.versions.node.split(".")[0]) >= 22;
  console.log(
    nodeOk
      ? c.ok(`node ${process.versions.node} (>= 22: global WebSocket available)`)
      : c.bad(`node ${process.versions.node} — browsr needs node >= 22`)
  );
}

const HELP = `browsr — browser control for agents (real Chrome tabs and DOM, MCP)

Usage:
  browsr install --extension-id <id> [options]   write the native-host manifest and
                                                 register the MCP server
  browsr uninstall [options]                     remove both registrations
  browsr status [options]                        show what is registered and where
  browsr fetch-text --in <urls.txt> --out <results.jsonl> [options]
                                                 read page text from a list of
                                                 URLs in background tabs

Options:
  --extension-id <id>   32-char unpacked-extension id (required for install)
  --dest <dir>          absolute directory for the host manifest (default:
                        Chrome's user-level NativeMessagingHosts)
  --chrome-dir <dir>    non-default Chrome profile root
  --uninstall           with install: same as running "browsr uninstall"
  --allow-worktree      allow installing from a PAI worker worktree (deliberate
                        tests only; normally refused — see the install output)
  -h, --help            this help

fetch-text options:
${FETCH_TEXT_USAGE}

The MCP server itself is started by your MCP client, not by hand.

First run:
${EXTENSION_LOAD_STEPS}`;

const INSTALL_HELP = `browsr install — write the Chrome native-host manifest and register the MCP server

Usage:
  browsr install --extension-id <32-char-id> [--dest <dir>] [--chrome-dir <dir>]

What it does:
  1. Writes ${MANIFEST_NAME} into Chrome's user-level NativeMessagingHosts
     directory, pointing at the bundled host with allowed_origins locked to
     that one extension id. The launcher script is rewritten whenever its exec
     target differs or no longer exists, so a stale launcher cannot survive an
     "unchanged" manifest.
  2. Registers "${MCP_KEY}" in ~/.claude.json (backup: .claude.json${BACKUP_SUFFIX}).
  3. Prints the remaining manual steps.

Install refuses to run from a PAI worker worktree or an npx cache — both are
disposable and would leave dangling registrations. Use --allow-worktree for
deliberate tests.

You need the extension id first:
${EXTENSION_LOAD_STEPS}

After install:
${RESTART_CHROME_NOTE}
Then restart Claude Code to pick up the tools.`;

/** fetch-text runs asynchronously and exits with its own status codes. */
async function runFetchTextCommand(argv: string[]): Promise<void> {
  let parsed: FetchTextOptions & { help?: boolean };
  try {
    parsed = parseFetchTextArgs(argv.filter((a) => a !== "fetch-text"));
  } catch (e: any) {
    process.stderr.write(`browsr: ${e.message}\n\n${FETCH_TEXT_USAGE}\n`);
    process.exit(1);
  }
  if (parsed.help) {
    console.log(FETCH_TEXT_USAGE);
    return;
  }
  const client = new BridgeClient();
  const run = await runFetchText(parsed, client);
  if (run.stopped) {
    process.stderr.write(
      `browsr: bridge unreachable — stopped after ${run.results.length} result(s): ${run.error}\n`
    );
    process.exit(1);
  }
  client.close();
}

function main(): void {
  const command = process.argv[2];
  const args = process.argv.slice(3);

  // fetch-text has its own flag set (--in/--out/...), which parseOptions does
  // not know — parse it BEFORE parseOptions ever sees the args.
  if (command === "fetch-text") {
    runFetchTextCommand(args)
      .then(undefined, (e: any) => {
        console.error(c.bad(e.message));
        process.exit(1);
      });
    return;
  }

  const opts = parseOptions(args.filter((a) => a !== command));

  try {
    switch (command) {
      case "install": {
        if ((opts as any).help) {
          console.log(INSTALL_HELP);
          break;
        }
        if (opts.uninstall) {
          uninstall(opts);
          break;
        }
        install(opts);
        break;
      }
      case "uninstall":
      case "remove":
        uninstall(opts);
        break;
      case "status":
        status(opts);
        break;
      case "--help":
      case "-h":
      case undefined:
        console.log(HELP);
        break;
      default:
        console.log(HELP);
        process.exit(1);
    }
  } catch (e: any) {
    console.error(c.bad(e.message));
    process.exit(1);
  }
}

// Run only when executed as a script, so the test suite can import the
// functions above without triggering the CLI dispatch.
// Compare real paths: argv[1] may be a symlink (~/dev, npm global bin).
function detectMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}
const isMain = detectMain();

if (isMain) main();

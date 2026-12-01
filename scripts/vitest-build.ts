import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// cli.test.ts drives the compiled dist/cli.js, which is gitignored and so
// absent in a fresh checkout or worktree. Build it once before the suite.
export default function setup(): void {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  execFileSync("npx", ["tsc"], { cwd: root, stdio: "inherit" });
}

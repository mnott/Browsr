// bun rolodex-experience-json.ts <rolodex-dir> <snapshot-dir> <out.json> <slug...>
// Parses only the named snapshots with the rolodex parser and writes the `import experience` JSON.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const [rdir, dir, out, ...slugs] = process.argv.slice(2);
const { parseSnapshot, SNAP_SUFFIX, LINKEDIN_PREFIX } = await import(join(rdir, "src/core/experience-parse.ts"));
const records = [];
for (const slug of slugs) {
  const path = join(dir, slug + SNAP_SUFFIX);
  if (!existsSync(path)) continue;
  const buf = readFileSync(path);
  const text = buf.toString("utf8");
  if (text.startsWith("#NOEXPERIENCE")) continue;
  records.push({ linkedin: LINKEDIN_PREFIX + slug, sha: createHash("sha256").update(buf).digest("hex"), path, crawled_at: statSync(path).mtime.toISOString(), positions: parseSnapshot(text) });
}
writeFileSync(out, JSON.stringify(records));
console.log(records.length);

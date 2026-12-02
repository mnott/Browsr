# LinkedIn slow sync

After LinkedIn signed the account out for unusual activity, all LinkedIn jobs follow these rules (`scripts/linkedin-pace.mjs`).

- **Pace**: one profile per 2-3 minutes, uniformly jittered (`PACE_MIN_S=120`, `PACE_MAX_S=180`).
- **Daily cap**: at most 100 profiles opened per local day (`DAILY_CAP`). Counter: `<vault>/_sources/linkedin-experience/_daily-count.json`, shared by all jobs. Each profile page visit or search counts once.
- **Blocks**: 35 profiles (`BLOCK_SIZE`), then a 60-90 minute pause (`BLOCK_PAUSE_MIN`/`BLOCK_PAUSE_MAX`). A full day is 35 + 35 + 30.
- **Lock**: one LinkedIn job at a time. `_linkedin.lock` holds `{pid, job, since}`; a dead pid or a lock older than 6 h is taken over. A job that finds the lock held exits with code 4.
- **Order**: cards listed in `PRIORITY_FILE` (Swiss contacts, then by mail volume; produced elsewhere) first, then the rest alphabetically. Already processed cards are skipped, so every run resumes where the last stopped.
- **Stop rule**: any job that sees the signed-out page exits with code 3. `linkedin-daily.mjs` then writes `_stopped.json` with today's date and does not start again that day unless run with `--force`.
- **Schedule**: `linkedin-daily.mjs` runs whatsnew, enrich and photos one after another inside the shared cap; see `linkedin-daily.plist.example` (09:00 daily). `--dry-run` prints the plan and runs nothing; `rolodex-enrich.mjs --dry-run` prints its candidates and plan.

# omnifactum — architecture

Last checked against: `00a35c9` on 2026-12-25 for the API, You and Agent rows, `OMNI_ACTOR`, the secrets list, I5, I6, I7 and I9 (R62); `0a65390` on 2026-12-01 (Agent row, I1b and the I1b known gaps); `d51b0b4` on 2026-11-13; I1 against `1bbef66` on 2026-11-25; the backup row, I26 and the stale-backup decision against `be55632` on 2026-11-26; the sweep row, I27 and the R39 decision against `26114b0` on 2026-12-07

## Purpose and boundaries

A GTD task manager (`omni`) shared by you and your agents: six lists (inbox, next, waiting,
someday, review, done), projects, a tickler and a weekly review, in separate accounts (work,
home). You capture, clarify and decide; agents take `next` tasks tagged `agent` and submit them
to `review`. Only you mark work done.

**Out of scope:** AI inside the app; undo, trash or version history (backups are the way back);
exposure to the internet (plain HTTP, tokens stored as-is); encrypting PINs in transit;
the old markdown vault as live storage (read only by `omni import`).

## Components and data flow

```mermaid
flowchart LR
  user[You, browser] -->|session cookie, picked account + PIN| server[omni serve]
  you2[You, CLI] -->|you token| server
  otto[otto run: omni-work] -->|agent token| cli[omni CLI --json]
  cli -->|POST /api/cli, Bearer token| server
  server --> db[(omni.db, sqlite WAL)]
  local[omni account / import / backup] -->|opens the file directly| db
  vault[(old markdown vault)] -->|read only| local
```

| Component | Where | Does |
|---|---|---|
| CLI | `src/cli.ts`, `src/client.ts` | `serve`, `service`, `backup`, `account`, `import` run locally; every other command is sent to the server |
| Commands | `src/commands/` | Every command, run on the server against the caller's account (`src/commands/run.ts`); defined once for CLI and agents |
| Server | `src/server/server.ts` | Bun.serve: web bundle at "/", sessions, event stream, API; tickler sweep every minute (each item in its own transaction, I27), backup check every hour |
| Request guard | `src/server/hostCheck.ts`, `src/server/pinLimit.ts` | Host/Origin check before any /api route; 5 wrong PINs a minute per address, then 429 |
| API | `src/server/api.ts` | JSON routes, each write declaring its roles; intentions re-planned on the row; a replacement (PATCH) is checked against the version in `If-Match`, or `version` in the body, only if the caller sends one (`expectedVersion`; the web app always does) |
| Pure core | `src/core/` | Tasks, capture syntax, clarify, recurrence, filters, roles (`src/core/roles.ts`), the agent contract (`src/core/agentsDoc.ts`) |
| Store | `src/db/store.ts` | One account seen by one actor; runs core's planners against the row inside one transaction and records an event |
| Data layer | `src/db/` | Schema and migrations (`src/db/database.ts`), auth, events, projects, tickler, weekly, backups, file modes |
| Vault reader | `src/store/`, `src/local/import.ts` | Scans an old markdown vault for `omni import`; not used at runtime |
| Web app | `src/web/` | React 19, bundled by Bun from `src/web/index.html`; keyboard-first |
| Service | `src/local/service.ts` | launchd agent (macOS), log at logs/serve.log in the data directory |
| Agent skill | `skills/omni-work/SKILL.md` | Find, read, do, submit; copied to ~/.claude/skills and run by otto |
| Installer | `install.sh` | bun install + bun link |

## Where state lives

| State | Where | Survives a crash? | Backed up? |
|---|---|---|---|
| The database (accounts, PINs, tokens, sessions, tasks, logs, projects, ticklers, weekly, events) | omni.db in the data directory (`--dir`, else OMNI_DIR, else ~/.omnifactum; `src/config.ts`) | yes: WAL, busy timeout 5 s | daily VACUUM INTO backups/, integrity-checked, renamed into place, newest 14 daily kept; `omni backup` copies never pruned (`src/db/backup.ts`); plus an `omni-label-pre-migration-v<n>-<timestamp>.db` copy taken before an existing database is migrated, never pruned, shown by `omni backup list` (I24). A daily backup that fails only logs, so one that has stopped for 36 hours is said aloud: `backupStatus` in `src/db/backup.ts` (I26) |
| The CLI's saved token | token in the data directory (`omni account token … --save`; `src/client.ts`) | n/a | no |
| PIN-guess counts | memory (`src/server/pinLimit.ts`) | no: a restart forgets | no |
| The tickler sweep's last success (the last sweep with no error but busy) | memory in the server, copied with the server's start time to sweep.json in the data directory while it runs, removed when it stops cleanly (`sweepStatus`, `writeSweepFile` in `src/db/tickler.ts`); read by `/api/session` and `omni service status` (I27) | no: a restart starts the clock again; a server that died leaves sweep.json, which then reads as stalled | no |
| Server log (service only) | logs/serve.log in the data directory | n/a | no |

The server checks for today's backup on start and every hour, so a sleeping Mac still gets one.
Backups sit on the same disk. Migrations are an append-only numbered list in
`src/db/database.ts`, each applied in its own transaction and recorded in PRAGMA user_version;
a failing one rolls back. No down migrations: undoing a bad one means restoring the pre-migration
backup taken just before it (I24). A database at a higher version than the code knows is refused
at open, unchanged, before the default accounts are seeded (I25).

## Trust boundaries

Auth is attribution, not security (`src/db/auth.ts`): a token names an account and an actor,
and the server decides by the token's role, never by `--actor` or OMNI_ACTOR. Those only relabel
the log for a person's token, ignored on an agent's (`effectiveStore` in `src/commands/run.ts`).
**So an `agent:` name set that way on your token is a label, not a limit:** `omni done` does refuse
it without `--force` (`src/commands/modify.ts:81`), but the caller has all your permissions, and
dropping the variable is enough to use them. Only an agent's own token holds an agent back.

| Actor | Gets in by | Can | Can't |
|---|---|---|---|
| You (and any program holding your token, whatever `OMNI_ACTOR` says) | `you` token (CLI), or a browser session after picking an account (and its PIN, if set) | everything | issue tokens over HTTP (no endpoint) |
| Agent | `agent:<name>` token for one account | read anything, add, note, tag, submit, move to a state other than done; over HTTP only: edit a task's title, body, due, defer, waiting-on and project, a done task's too (PATCH `/api/tasks/:ref`, `src/server/api.ts:743`) and clarify a task into next, waiting or someday (`src/server/api.ts:463`); **create a project by naming one that doesn't exist** when capturing, editing or clarifying a task over HTTP (`projectStemFor`, `src/server/api.ts:176`; `ensureProject` in `src/db/projects.ts`), where `omni add -p` only leaves the name on the task. **Not intended, but allowed today (I1b):** capture straight into done with `omni add -s done`, move a task out of done, and clarify a done task back into next, waiting or someday over HTTP (`src/server/api.ts:769`) | move a task to done, `done`, rm/DELETE, clarify-discard, `--force`, reorder a list, record the weekly review, use the project routes and commands that write (create with an outcome, edit, rename, move), write ticklers |
| Shell access as you | `omni account` opens the database directly | issue or revoke any token, set PINs | (outside the model) |
| The network | binds 127.0.0.1 unless `--host`/OMNI_HOST; refuses a non-loopback bind while any account has no PIN; Host must be a loopback name with our port or allowed; foreign-Origin writes get 403 | reach "/" and the account list; open any PIN-less account in a browser (as `you`); the rest needs a token or session | DNS-rebind, or guess PINs faster than 5 a minute |

Secrets on disk: tokens and browser session ids in the database, in plain text; PINs there only as
hashes (`setPin` in `src/db/database.ts`); a token in the token file. Directories 0700,
database, -wal, -shm, backups and token 0600; `omni serve` tightens looser ones on every start
(`src/db/fileModes.ts`, copied from legenda). The logs/ directory isn't in that set.

## Invariants

| # | Invariant | Enforced by |
|---|---|---|
| I1 | An agent token can't move a task to done, run `done` (with or without `--force`) or delete: exit 2, task unchanged | `tests/e2e/agent-roles.test.ts`: "mv … done, done --force and rm --yes exit 2, and the task is unchanged", "DELETE, done, move to done, clarify-discard and force return the refused envelope" |
| I1b | An agent can't put work in done, or take it out, by any path | **not enforced** (R20, open). Three paths are open: `omni add -s done` by CLI creates a task in done (`src/commands/run.ts:97` has no `agentRefuses`; the HTTP route does refuse it, `src/server/api.ts:739`); and a move checks only the destination, so an agent can move a task out of done by CLI or HTTP (`src/commands/run.ts:115`, `src/server/api.ts:750`); and clarify refuses an agent only a discard (`src/server/api.ts:769`) and checks `from` only against the task's current state (`:442`), so an agent can clarify a done task with `from` done back into next, waiting or someday. No test covers any of them |
| I2 | An agent can't record the weekly review or write ticklers | `tests/e2e/agent-roles.test.ts`: "recording the weekly review and the tickler routes are refused" |
| I3 | Every write route and command declares its roles; undeclared means refused | `tests/e2e/agent-roles.test.ts`: "every non-GET route has a role declaration, and the table names every route", "every command has a role declaration, and the table names every command", "a command name the dispatcher does not know is refused, not run" |
| I4 | A token's actor is `you` or `agent:<name>`, checked when made and when used | `tests/e2e/agent-roles.test.ts`: "createToken refuses an actor that is neither you nor agent:<name>", "an existing token with such an actor is refused, with how to re-issue it" |
| I5 | `submit` moves work to review and needs a note. Review itself doesn't: an agent can `move` a task there with none (`omni mv <task> review`, or `/api/tasks/:ref/move`) | `tests/e2e/review.test.ts`: "submit moves the task to review with the note attached", "submitting without a note is refused, since the note is the whole point" |
| I6 | Concurrent writers lose nothing; a task completes once. Every write takes the lock first with `BEGIN IMMEDIATE` (`batch` in `src/db/store.ts`), so a second process writing to the file can't slip in between a read and its write | `tests/e2e/concurrency.test.ts`: "every tag survives, none is lost — agents at a shell and a person in a browser", "exactly one succeeds and the rest say so clearly". Their writes all go through one server process, so **`BEGIN IMMEDIATE` is unenforced**: with a plain `BEGIN` no test fails |
| I7 | A replacement that names the version it was made from is refused with the current task (409) if that is stale. One that names none is applied over whatever is there (200) | `tests/e2e/concurrency.test.ts`: "is refused with the current task, rather than overwriting what an agent did"; `tests/e2e/contract.test.ts`: "a stale PATCH really is refused with 409 and the current task, as it says" |
| I8 | Accounts never see each other's tasks | `tests/db/store.test.ts`: "accounts never see each other's tasks" |
| I9 | Every committed change to a task, project or tickler item is an event naming its actor. The weekly review's log is not: recording a pass emits only the events of the active projects it stamps, so none when there are none (`recordWeekly` in `src/db/weekly.ts`) | `tests/db/store.test.ts`: "every committed change is announced with who made it" |
| I10 | With --json, success and failure are one envelope on stdout; exit codes 0–4 | `tests/e2e/contract.test.ts`: "match the ones the app uses", "a failure really is an envelope on stdout with stderr empty, as claimed"; `tests/e2e/concurrency.test.ts`: "a write reports busy as JSON on stdout, with nothing on stderr" |
| I11 | `omni agents` and /api/agents serve the same contract, and its commands run | `tests/e2e/contract.test.ts`: "omni agents prints it, and the server serves the same text", "the ones in the command table run without erroring" |
| I12 | A foreign Host, or a write with a foreign Origin, gets 403 | `tests/e2e/r2-host-origin.test.ts`: "Host: evil.example is refused with 403, naming the host and how to allow it", "a POST with a foreign Origin is refused with 403 and changes nothing" |
| I13 | Binds 127.0.0.1 by default; won't bind wider while an account has no PIN | `tests/e2e/r2-serve.test.ts`: "with no host flag or env, omni serve listens on 127.0.0.1 only", "omni serve --host 0.0.0.0 with a PIN-less account exits non-zero naming that account" |
| I14 | A sixth wrong PIN in a minute from one address gets 429 | `tests/e2e/r2-host-origin.test.ts`: "a sixth wrong PIN inside a minute from one address is refused with 429" |
| I15 | Data files are private, and serve tightens looser ones | `tests/e2e/r2-serve.test.ts`: "a new data directory is created 0700 with the db, -wal, -shm, token and backups 0600", "after start on a loose data dir, every private file and directory is tightened" |
| I16 | One good backup a day, 14 kept, a failed one leaves nothing | `tests/db/backup.test.ts`: "happens once a day, however often the server checks", "keeps only the most recent fortnight, plus any taken on demand", "a failed backup leaves nothing that looks like one" |
| I17 | A recurring item adds nothing while its last task is still open | `tests/db/recurring.test.ts`: "while the last one is still open, a firing adds nothing but the schedule moves on" |
| I18 | Tokens are issued only on the server machine, never over HTTP | **unenforced:** true by absence of an endpoint; no test asserts it |
| I19 | Tests never touch the real data directory | **unenforced:** the preload `tests/setup.ts` points OMNI_DIR at a temp dir; no test asserts it |
| I20 | Migrations are append-only; a shipped one is never edited | **unenforced:** a comment in `src/db/database.ts`; candidate for a schema guard test |
| I21 | `src/core/` is pure (no fs, db, clock, randomness, React) | **unenforced:** a rule in `README.md`; candidate for an import check |
| I22 | Every omni command the skill uses exists | **unenforced:** no test reads `skills/omni-work/SKILL.md` (legenda has one) |
| I23 | No AI in the app | **unenforced:** no model SDK in `package.json` today; nothing stops one being added |
| I24 | An existing file-backed database is backed up as `pre-migration-v<n>` before it is migrated, and the daily prune never removes that backup | `tests/e2e/r16-pre-migration-backup.test.ts`: "an older file-backed database is backed up once, at its old version, before it is migrated", "a brand-new database and :memory: are not backed up", "a daily prune past the keep count leaves the pre-migration backup in place" |
| I25 | A database newer than the code is refused (exit 4) with the file and its -wal byte-for-byte unchanged and no accounts seeded; one exactly at the code's version opens | `tests/e2e/r16-newer-database-refused.test.ts`: "a database one version newer than this build is refused, byte-for-byte unchanged, naming both versions and the backup folder", "a newer database with un-checkpointed -wal frames is refused, the main file and the -wal both byte-for-byte unchanged", "the CLI and omni serve refuse a newer database with exit 4, and the envelope with --json", "a database exactly at this build's version opens as before" |
| I26 | A daily backup more than 36 hours old (`BACKUP_STALE_MS`) is reported by the signed-in `/api/session` reply (`backup: {last, stale}`; a signed-out request gets a 401 with no such field, and a server run without backups omits it), by the banner on every page (`src/web/BackupWarning.tsx`), and by `omni service status` (the backup line and a warning whether or not the server is running, and exit 1); on-demand, labelled and pre-migration backups don't count as the daily one | `tests/e2e/r30-stale-backup.test.ts`: "the session reply says the daily backup is stale past 36 hours, with its time, and not at 35", "a fresh on-demand, pre-migration or labelled backup beside an old daily one is still stale", "with no daily backup at all, stale only once the server has been up that long", "backupStatus is exact at the edge: 36 hours is not stale, a second more is", "a server with no data folder says nothing about backups"; `tests/unit/service.test.ts`: "service status warns and exits 1 when the daily backup is stale, running or not", "service status exits 0 without a warning when the daily backup is fresh", "service status with no daily backup warns only when the database is itself more than 36 hours old"; `tests/unit/backup-warning.test.tsx`: "the backup banner renders its line when stale and nothing otherwise" (a render to markup; **the banner in a real browser is unverified**: no browser run here) |
| I27 | A tickler or recurring item that throws doesn't stop the others in the sweep: each is its own transaction, and an error that isn't SQLite busy is logged with the account and item id. A sweep that hasn't worked for 10 minutes (`SWEEP_STALE_MS`; a busy database alone is not a failure) is reported by the signed-in `/api/session` reply (`sweep: {last, stale}`, omitted when the server doesn't sweep), by a banner (`src/web/SweepWarning.tsx`), and by `omni service status` (a warning and exit 1, read from sweep.json, so only while a server is running or after one died) | `tests/e2e/r39-sweep-stall.test.ts`: "a recurring item that throws does not stop a good one beside it, and is logged with its account and id", "the session reply says the sweep has stalled at 10 minutes and not at 9", "a busy database alone is not a failure: the sweep still counts as working, and the item fires once it is free", "sweepStatus is exact at the edge: 10 minutes is stalled, a millisecond less is not", "a server that does not sweep says nothing about the sweep"; `tests/unit/service.test.ts`: "R39: service status warns and exits 1 when the tickler sweep has not worked for 10 minutes, and not at 9", "R39: service status says nothing about the sweep when no server left a record of one"; `tests/unit/sweep-warning.test.tsx`: "the sweep banner renders its line when stalled and nothing otherwise", "the sweep banner is its own full-width row, alone or under the backup banner" (render to markup and CSS text; the banner in a real browser was seen only outside the repo's tests) |

## Decisions

There is no PLAN.md or DESIGN.md: `README.md` is the design record. Dates are commit dates.

- 2026-09-12 · Tasks as markdown files, read by scanning the directory · plain text an agent can edit · 2776950
- 2026-09-23 · Web app and one sqlite file with accounts replace the TUI and the files; `omni import` brings a vault over · one writer (the server) makes concurrent edits safe · c167232
- 2026-09-23 · Daily backups checked hourly rather than at a fixed time · a sleeping laptop misses 3am · a51d235 · since R30 a daily backup that has stopped for 36 hours is said by the session reply, a banner and `omni service status`, which exits 1 for it (I26)
- 2026-09-24 · Tickler items, one-off and recurring · `next` stays literal: things arrive on their day · a6b95d9 · since R39 each item is swept in its own transaction and a sweep stalled 10 minutes is reported (I27)
- 2026-10-24 · Deny-by-default roles on every route and command (R1) · an agent must never finish or delete work · 2205993, f64a06b
- 2026-10-24 · Bind 127.0.0.1, Host/Origin check, PIN limit, private data files (R2) · LAN and DNS-rebinding exposure; copied from legenda · 6766fd8, ccd6c58, 1b4c355, acf28ae
- 2026-11-13 · Back up before migrating; refuse a database newer than the code (R16) · a landed change migrates real data on restart, and an older build must not run against a schema it doesn't know; the version is read through a read-only connection so a refusal writes nothing · copied from legenda's R16 (2893883, cc6d4a5), itself from lectio's pre-migration backup · d51b0b4
- 2026-11-26 · A stopped daily backup is said by the session reply, a banner and `service status` (R30) · a failed backup only logged, and the folder still looked full; it rides on the signed-in `/api/session` reply because omnifactum has no health route and a token-less one would answer strangers; `service status` no longer always exits 0 · copied from legenda's `backupStatus` and `BACKUP_STALE_MS`
- 2026-12-07 · Each tickler item swept in its own transaction; a sweep that hasn't worked for 10 minutes is said by the session reply, a banner and `service status` (R39) · the sweep swallowed every error per account, so one bad item stopped every recurring item in that account, silently · copied from R30's `backupStatus`; the server keeps the last success in sweep.json for `service status`, and removes it on a clean stop so a stopped server is not "stalled"

## Family

Follows legenda's map except (shared design: `~/workspace/architect/FAMILY.md`):

- The CLI is `omni`; commands run on the server through one route (POST /api/cli) rather than
  one endpoint each.
- Agents submit to a `review` list with a note; only you mark done (legenda's agent suggests).
- Accounts: one database holds several separate sets of lists, each token bound to one.
- The browser signs in by picking an account and its PIN, not by trading a token.
- A `store` layer (`src/db/store.ts`) runs core's planners against the live row; replacements
  carry `If-Match`.
- The server sweeps the tickler (deferrals, recurring items) every minute; no web polling.
- No PLAN.md: the README is the design record. The skill has no check script.

## How to verify a change

Rung 1 on the verifiability ladder (`~/workspace/architect/VISION.md`), re-checked: unit and e2e
tests run with one command and the red/green workflow (new tests against the base commit in a
throwaway worktree) works. Part of rung 2: `tests/helpers/cli.ts` (`omniSpawn`) runs the real
CLI against a real server on a temporary database, but only inside the suite; nothing drives the
web app in a browser. No evidence script (rung 3).

```bash
bun install --frozen-lockfile
bun run test            # typecheck + the whole suite
```

## Unverified

- Known gap, not enforced (I1b, R20 open): an agent can capture a task straight into done with
  `omni add -s done` (`src/commands/run.ts:97`).
- Known gap, not enforced (I1b, R20 open): an agent can move a task out of done, reopening work
  you accepted (`src/commands/run.ts:115`, `src/server/api.ts:750`).
- Known gap, not enforced (I1b, R20 open): an agent can clarify a done task back into next,
  waiting or someday with `from` done (`src/server/api.ts:442`, `:769`; shown on a temporary
  instance at `0a65390`: HTTP 200, done -> next).
- The user's running instance: bind, allowed hosts, PINs, which tokens exist, and whether the
  omni-work otto run is set up as the README describes.
- The omni-work skill in a real otto run (nothing tests it).
- The launchd service on a real machine (`tests/unit/service.test.ts` checks the plist and calls).
- That a failed migration leaves the database usable (no test makes one fail).
- The pre-migration backup on a real upgrade: I24's tests build the older database by hand from
  all the shipped migrations but the last. Restoring one is by hand.
- `omni import` against a real old vault (`tests/store/scan.test.ts` covers the scanner only).
- The web app's screens: no browser test.

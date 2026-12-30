# MARP workspace

**Read [AGENTS.md](AGENTS.md) first.** It is the tool-neutral source: the workflow and its
gates, the rules that are not negotiable, how assumptions are surfaced, and the testing
doctrine. This file is the operational companion — how to build, run and test each part,
and what currently does not work. Where the two ever disagree, `AGENTS.md` wins.

@AGENTS.md

<!-- The line above is not decoration: Claude Code imports that file here, so the
     platform rules arrive with this one rather than depending on the agent choosing to
     follow a link. A pointer is a hop, and a hop is where a hurried agent skips. -->


This is the workspace root for the MARP ecosystem. Each subdirectory listed below is an independent Git repository. Work here when a change spans more than one component.

`services/repos.yml` is the canonical registry.

## Spawning an agent

`AGENTS.md` carries the rules for working alongside other agents — read *Working in
parallel* before you spawn one. This is the part that is easy to forget, so it is written
out: **every spawn prompt starts by pointing at the harness.** An agent that has not read it
guesses at the gates, pushes when it should not, and verifies at a tier that cannot see what
it changed.

Paste this in, filled out:

```
You are working in <repo> at <path>, on MarineAppliedResearch/<repo>#<issue>.

Read these first, all of them, before touching anything:
  - <repo>/AGENTS.md          the harness: gates, testing doctrine, permissions, and
                              how to work alongside other agents
  - the issue, with `gh issue view <issue>`, and the issues it references

Branch from <base> — not develop, because <why>. `git fetch` first.

Do not push and do not open a pull request; that is the human's gate.
Commit as Isaac Assegai <isaac.a.travers@gmail.com>, never an assistant.
```

Then add the task itself. `AGENTS.md` lists what else to give it — the branch, the issue
number rather than a summary, which files are being changed elsewhere, and what its report
must contain.

**Do not tell an agent to pick a default instead of stopping at a blocking assumption.**
That converts a five-minute question into an hour of rework; it has already happened here.

## Getting the workspace

`scripts/marp.ps1 setup` takes a bare clone of this repository to a running
database with a login: clones every component, installs marp-api's
dependencies, writes its `.env`, builds the database, sets the first
administrator's password, and writes the annotation GUI's application token.
Idempotent, so re-running after a failure is the fix.

`scripts/marp.sh` is the POSIX counterpart for everything except `setup`.

`clone` is the default command. Any command takes one repository, by registry
name (`marp-api`) or directory (`MARP_API`).

Four orderings in `setup` are load-bearing, and each was a bug first:

- **npm install before the database.** The database step ends by having
  marp-api load its schema, which needs its dependencies.
- **`.env` before the database.** The bootstrap migration names the first
  administrator from `BOOTSTRAP_ADMIN_NAME` in `.env`. Writing `.env`
  afterwards meant the migration had already defaulted the name.
- **The admin password after the migrations.** The account does not exist
  until they run.
- **The token last.** It needs the permission catalog the migrations seed.

Adding a component means editing `services/repos.yml` and `.gitignore`, not
the scripts. `doctor` fails when those two disagree.

### Which branch gets cloned

`default_branch` in the registry is the branch to **develop on**, not GitHub's
default. They differ: marp-api's GitHub default is `master`, a year and 147
commits behind, with no `routes/` and no `db/baseline/` -- a workspace cloned
from it cannot build its own database, which is exactly what happened.

`develop` for marp-api, marp-inference-worker and video-processing-gui.
`develop` everywhere the harness manages, including the umbrella itself: work is pull
requested onto `develop` and `master` is only ever reached by promoting a release.
marp-video-player and the umbrella had no `develop` until 2026-09-09, which is why their
pull requests were going to `master` — both were branched from `master` at that point.

marp-jellyfin is the exception and stays on `master`: it is a vendor fork outside the
harness, and its branch model is Jellyfin's rather than ours.

## The database

`marp db up` downloads a self-contained PostgreSQL 18.6 into `.postgres/`,
starts it on 127.0.0.1:5432 and has marp-api load its schema. No installer, no
administrator rights, no VM, no container. `marp db destroy` throws the
database away but keeps the download; `.postgres/` is git-ignored.

Because PostgreSQL lives inside the workspace, the workspace cannot be deleted
while it is running. `marp db down` first.

### The development database is not disposable any more

**Do not run `marp db destroy`, and do not assume the database can be rebuilt.**
It used to be true that it could; it stopped being true on 2026-09-10.

It now holds a corpus that was built slowly and cannot be regenerated in an
afternoon: **observations and keyframes from three GPU inference runs over three
different dives of real Jellyfin video, the thumbnails extracted from that video,
and real review decisions** made through the mosaic — some of which are the
evidence behind recorded walkthroughs. Roughly fifteen minutes of GPU time, plus
the Jellyfin extraction, plus the reviewing.

**A destroy is still permanent, but it no longer has to be fatal.** `MARP_API#125`
landed on 2026-09-11, so there is a way to take a copy and put it back — see
*Copying the corpus out, and back* below. That makes `marp db dump` the thing to
run before anything risky, and it does not make `destroy` safe: a dump you did not
take is not a backup, and the corpus grows every time somebody reviews a page.

Two related habits, both of which have already cost time here:

- **Seed it, do not type it.** The pipeline context — project, session, model and
  its species rows — is `MARP_API`'s `scripts/seed-inference-context.js`. That
  script exists because these rows were once inserted by hand, lost to a destroy,
  and had to be reconstructed from error messages. Run the seeder; do not
  reproduce its rows from a transcript.
- **A test must seed what it asserts.** CI builds an empty database, so a test
  that borrows an existing row passes here and fails there — and the reverse is
  now true as well, which is newer and less obvious: a test asserting a table is
  empty, or counting rows across a whole table, passes only while nothing real is
  in it. Five did, and broke the day real reviews arrived.

### Copying the corpus out, and back

`marp db dump` takes a loadable copy of what is in the development database, and
`marp db load <dump> <thumbnails-dir>` puts one back into the database that is
already running. They exist because the development database holds work that
cannot be regenerated in an afternoon and had no backup at all until #125.

Five things about them, each of which is the reason for a decision rather than a
detail:

- **A dump is two things**, so a load takes two inputs. `observation_thumbnails`
  records a filename and the JPEG lives under marp-api's git-ignored `storage/`,
  so a dump of the rows alone restores a corpus whose every tile is a broken
  pointer -- which looks restored and is not.
- **A load refuses by default.** Without `-Apply` it connects, counts, says what
  it would destroy and stops; with `-Apply` it still refuses a database that
  already holds a corpus until `-Force`. `--apply` and `--force` from `marp.sh`.
- **A dump is the test fixture, and it is meant to travel.** It carries users,
  `auth_identities` and `service_tokens` deliberately, because a database nobody
  can log into is not a usable workspace -- so a second machine, an agent's
  isolated copy and a fresh clone all come up as the same environment. Every
  account in it is a test account. `marp db publish` puts it on a release and
  `marp db fetch` gets it back; that is the path, and it is what workspace setup
  uses. It lands in marp-api's git-ignored `.marp/local/`, and
  `MARP_API/.marp/local/corpus-dump.md` is where to look for the last one.

  **Never committed**, and that is about size rather than secrecy: it is tens of
  megabytes and it changes whenever the test data changes, so committing it would
  add that to permanent history on every refresh and every clone would carry every
  version forever. And never a home for a real credential -- the moment an account
  in it is one somebody actually uses, it has stopped being a fixture, and the fix
  is to replace the account rather than to stop publishing the dump.
- **The load checks its own work**, comparing what it produced against a manifest
  written when the dump was taken. A dump that cannot be loaded is not a backup.
- **A second database needs `-ThumbnailDir`, and `load` refuses without it.** The
  pictures belong to the database that names them, so a load aimed at a second
  database with `-DataDirName` has to be told where that database keeps them --
  otherwise it replaces the directory `MARP_API/.env` names, which belongs to a
  different database, and reports success while doing it. `dump` warns instead of
  refusing: it reads, so it destroys nothing, but the dump it produces would carry
  the wrong pictures and verify against its own manifest anyway. `--thumbnail-dir`
  from `marp.sh`. It is **named, never derived** -- where marp-api keeps its files
  is marp-api's decision, and a path computed here would be a second copy of it.

The same boundary as the schema: the verb is wired here and the work is
marp-api's `scripts/dump-corpus.js` and `scripts/load-corpus.js`. This side
supplies the two things marp-api deliberately does not know -- where `pg_dump` is,
and which database is running.

Two boundaries worth not blurring:

- **The schema belongs to marp-api**, which holds the baseline and the
  migrations. `db up` runs marp-api's own `scripts/init-database.js` and
  `db:migrate` rather than keeping a second copy here, which would drift the
  first time somebody adds a migration.
- **marp-api never learns where its database came from.** It reads five `DB_*`
  variables, as it always has. `db up` is one way to produce a PostgreSQL that
  satisfies them, with no more standing than the VM or a remote server.

On Linux it uses the installed PostgreSQL instead of downloading: the project
publishes no portable Linux build.

### PowerShell traps this script kept falling into

All four cost real time, and all four are silent:

- **`&` on a native command blocks until stdout reaches EOF.** `pg_ctl` exits
  at once but the server it spawns inherits the pipe, so starting the database
  never returned. Started via `Start-Process` now -- and *not* with `-Wait`,
  which waits for the whole process tree including the server.
- **stderr is fatal under `ErrorActionPreference = 'Stop'`.** An `npm notice`
  aborted setup; a `psql` notice killed `db status`. Native calls go through
  `Invoke-Native`, which relaxes the preference and believes the exit code.
- **A function returns everything it emits.** Returning an exit code alongside
  a command's output gives the caller an array, and `-ne 0` filters rather than
  compares -- so a failed step reported success. Exit codes go in
  `$script:LastNativeExit`; output goes to `Out-Host`.
- **Embedded quotes are not escaped for native arguments.**
  `"SequelizeMeta"` reached psql unquoted, was folded to lower case, and
  failed against a healthy database.

## Components

### marp-api — `MARP_API/`

The MARP API and application backend. Also serves the browser applications from `frontend/apps/`. The video player is no longer among them; it moved to its own repository.

- **Runtime:** Node 22.22.1, pinned in `.nvmrc`. Installed via nvm-windows at `C:\nvm4w\nodejs`.
- **Database:** `marp db up` from this workspace. `marp db status` says where yours is listening and `marp db env` prints the `DB_*` lines for `.env`. The shared VM that used to serve this is being retired; nothing here should name a host or a port, because `db up --port` makes any literal wrong.
- **Config:** `.env` in the repo root, git-ignored. `.env.example` documents every variable.

```bash
cd MARP_API
npm install
npm run dev                      # nodemon, or press F5 in VS Code
npm test                         # the whole suite; slow, for the end of a change set
npm run test:subsystems          # the subsystems, and which suites each one owns
npx sequelize-cli db:migrate:status
```

Serves `http://localhost:3000/`, `/api-docs`, `/developer-docs`.

### marp-video-player — `marp-video-player/`

Frame-accurate WebCodecs video player. Extracted from marp-api; the two are
deliberately disconnected, and marp-api does not consume it as a dependency.

- **Runtime:** Node 20+. ESM package (`"type": "module"`), so CommonJS config
  files carry a `.cjs` extension.

```bash
cd marp-video-player
npm install
npm run build        # ESM, IIFE, and minified standalone bundles
npm run serve        # player at http://localhost:8099/app/index.html
npm test             # 140 unit tests, seconds, no dependencies
```

`npm run test:e2e` is a real browser against a real Jellyfin server and takes
minutes. Do not run it for routine feedback; leave it to the person working.

The C# WebView2 host in `VIDEO_PROCESSING_GUI` consumes this player. Its
contract — the `MarpVideoEngine` global, the `postMessage` protocol, and
`app/player.html`'s query parameters — must not change casually. See that
repository's own `CLAUDE.md`.

### marp-file-server — `marp-file-server/`

Stores MARP's large files on their own server. MARP can use several, and one can work for several MARPs.
Dive video stays on marp-video-server.

- **Runtime:** Node 22+, no npm dependencies. Nothing is downloaded: its storage engine is in the repository.
- **Config:** `.env` in the repo root, git-ignored. `marp files setup` writes it, and MARP's half.

```bash
marp files setup                 # install and connect it; safe to run again
marp files up                    # start it. `down` stops it, `status` says what it holds
marp files service install       # have it start with the computer. A person has to allow it
marp files marps                 # the MARPs it works for, and adding one
cd marp-file-server
npm test                         # quick, no engine
npm run test:engine              # starts real servers on spare ports, half a minute
```

It describes itself at `/api-docs` and `/developer-docs`. **MARP works without it**: marp-api runs
the same program itself when no file server is in use. Maps still draw while one is down. The key it shares with MARP is never
printed; `marp files check` says whether both sides have the same one.

It keeps itself running and **updates itself from the copy marp-api carries**, `vendor/marp-file-server`. So a change
there reaches the others only once `scripts/update-file-server.js` has been run in marp-api. `src/keeper.js` is what
starts it, not `src/main.js`.

An agent's working copy of marp-api has no file server. A working copy of marp-file-server
gets its own ports, key and data folder, so it never touches the one in use.

### marp-video-server — `marp-jellyfin/`

Jellyfin fork, ~93 MB checked out.

**Does not build on this machine yet.** `global.json` pins .NET SDK `9.0.0` with `rollForward: latestMinor`, which stays within major 9. Only SDK 10.0.400 is installed, so `dotnet` refuses to resolve. Installing the .NET 9 SDK is deferred — Jellyfin currently runs on the VM, reached at `localhost:8096`. Revisit when local builds are actually needed.

### marp-inference-worker — `marp-inference-worker/`

Python ML inference service. Requires an NVIDIA GPU to run, not to build.

**The checked-in `.venv` is broken:** it points at `C:\Users\isaac\...\pythoncore-3.11\python.exe`, which does not exist for the current user. Python 3.12.10 is installed at `%LOCALAPPDATA%\Programs\Python\Python312`; the venv needs recreating against it. Deliberately 3.12 rather than the system 3.14, because `torch` and `ultralytics` wheels lag new Python releases.

This directory is owned by Windows user `isaac`, so git needed a `safe.directory` entry. Files are writable.

## Related repositories

### VIDEO_PROCESSING_GUI — `VIDEO_PROCESSING_GUI/`

Legacy Windows desktop annotation client. **Not part of a MARP deployment** — it is here because it consumes the MARP API and must be updated when that API changes.

- **Runtime:** .NET Framework 4.7.2, WPF. Windows-only and permanently so.
- Visual Studio Community 2026 is installed. `msbuild` is not on `PATH`; locate it via `vswhere`.
- Solution: `MAREGUI_PROOFofCONCEPT/MAREGUI_PROOFofCONCEPT.sln`.

## Cross-component work

Every component is its own repository, so a change spanning two of them is two
branches, two pull requests, and two merges. Open a tracking issue in `MARP`
and reference the component issues from it.

The coupling points that matter:

| Between | Contract |
| --- | --- |
| marp-api and VIDEO_PROCESSING_GUI | the HTTP API surface |
| marp-video-player and VIDEO_PROCESSING_GUI | the WebView2 bridge, the `MarpVideoEngine` global, and `player.html`'s query parameters |
| marp-api and marp-video-server | the Jellyfin API |
| marp-api and marp-file-server | the file server's `/v1` API, MARP's `/auth/principal`, and the shared key |

Nothing detects when a change on one side breaks the other. That gap is known
and untracked.

## How things are wired right now

Facts that are easy to miss and expensive to rediscover.

- **The GUI talks to the development API.** `VIDEO_PROCESSING_GUI/MAREGUI_PROOFofCONCEPT/data/API_IP_ADDRESS.txt` holds `http://localhost:3000`. It is a tracked file, changed to the production address when building for production.
- **Production is a long way behind.** `MARP_API` `master` is over 120 commits behind `develop` and is architecturally older: routes are registered inline in `server.js`, with no `routes/` directory. Rather than backporting into that older shape, the plan is to promote `develop` wholesale -- so `MARP_API#49`, which tracked a narrow keyframe hotfix, was closed in favour of one release. Ten auth/permissions migrations have never run on production and will apply during it.
- **Node needs to be on PATH explicitly** in a shell that was started before nvm-windows was installed. The nvm symlink is at `C:/nvm4w/nodejs`; prepend it. In VS Code, fully quitting and reopening fixes it.
- **Building the GUI from a terminal** needs `msbuild` located through `vswhere`, and output redirected away from the repository. See that repository's own `CLAUDE.md`.
- **Playwright's browser is installed** on this machine already; a new machine needs `npx playwright install chromium` once.

## Known gaps

- `marp-jellyfin` cannot be built locally (needs .NET 9 SDK). Deferred deliberately; it runs on the VM.
- `MARP_API` has 4 moderate dependency advisories left on `develop`, all in the
  sequelize chain, where npm's suggested fix is a downgrade to sequelize 3. Left
  deliberately; see `MARP_API#58`.
- `marp-inference-worker` virtualenv needs recreating against Python 3.12.
- No cross-component build or test command exists; each component is built on its own.
- Nothing verifies the GUI still works against a changed API or a changed player.
- The API repository was renamed `MARE_API` -> `MARP_API`. GitHub redirects the
  old name, so a stale reference works until somebody creates a new repository
  called `MARE_API`. Always write `MARP_API`.

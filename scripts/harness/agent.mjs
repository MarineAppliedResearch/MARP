/**
 * `marp agent` — set up an isolated working copy so an agent can run and test on its own.
 *
 * The model is deliberately simple: **an agent works on its own branch, in its own copy of
 * the repository, against its own database, on its own ports.** It runs its own tests,
 * reports back, and pushes the branch. Branches get merged the usual way. Nothing is
 * shared between two agents except the things that are meant to be shared.
 *
 * **Most tasks do not need this.** A branch in the checkout you already have costs
 * nothing and has its dependencies installed; this builds a whole copy and runs a full
 * `npm ci`, which is minutes. Spend that only for isolation: another agent already in
 * that repository, or a task that will disturb the database. On a second machine a plain
 * clone on a branch is the same thing for free.
 *
 * What is NOT isolated, on purpose:
 *
 *   - **Jellyfin.** Every agent talks to the central MARP media server. It holds the real
 *     library, the tests that touch it read far more than they write, and standing one up
 *     per agent would be absurd. A task that genuinely needs its own Jellyfin says so and
 *     gets one; nothing else should.
 *   - **The PostgreSQL binaries.** Downloaded once into .postgres/ and shared. Only the
 *     data directory is per-agent.
 *
 * Usage:
 *   marp agent start <repo> <branch>   isolated copy, database, ports, .env, dependencies
 *   marp agent list                    what is set up, and on which ports
 *   marp agent env <branch>            print the settings again
 *   marp agent stop <branch>           stop that agent's database, keep the work
 *   marp agent stop --all              stop every one of them
 *   marp agent remove <branch>         throw the whole thing away
 *
 * **Stop what you start.** `list` marks the ones still listening and says so at the end,
 * because a server outliving its work is not untidiness: one left running in a different
 * checkout was adopted by another workspace's browser tests, which then graded that
 * checkout's code for an hour without saying so. `stop --all` exists because the
 * per-branch form is the one nobody runs -- a finished agent leaves a server behind and
 * the next person has no idea which of a dozen branches owns it.
 */

import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, cpSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { join, resolve, relative, sep, basename } from 'node:path';
import { UMBRELLA, readRegistry, step, ok, warn, fail, dim, cyan } from './lib.mjs';
import { writeSetting } from '../files.mjs';

/** Where isolated copies live. Outside the umbrella, so it never sees them. */
const ROOT = resolve(UMBRELLA, '..', 'marp-agents');

/** Ports are searched from here upwards, so an agent never lands on a default. */
const API_BASE = 3010;
const DB_BASE = 5450;

const isFree = (port) => new Promise((done) => {
  const s = createServer();
  s.once('error', () => done(false));
  s.once('listening', () => s.close(() => done(true)));
  s.listen(port, '127.0.0.1');
});

/**
 * The port the shared development database listens on.
 *
 * Named rather than written into a comparison, because its whole job here is to be the
 * value an isolated working copy must *not* be using: a copy still pointing at it has
 * never been given a database of its own, whatever else its `.env` says.
 */
const SHARED_DB_PORT = 5432;

async function freePort(from, taken) {
  for (let p = from; p < from + 200; p++) {
    if (taken.has(p)) continue;
    if (await isFree(p)) return p;
  }
  throw new Error(`no free port from ${from}`);
}

/** Every agent's recorded settings, so ports are never handed out twice. */
function readAgents() {
  if (!existsSync(ROOT)) return [];
  const out = [];
  for (const entry of readdirSync(ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const meta = join(ROOT, entry.name, '.marp-agent.json');
    if (!existsSync(meta)) continue;
    try { out.push({ ...JSON.parse(readFileSync(meta, 'utf8')), dir: join(ROOT, entry.name) }); }
    catch { /* unreadable; treat as absent */ }
  }
  return out;
}

const git = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8' });

/** How many files ended up somewhere — reported so a silent empty copy is visible. */
function countFiles(dir) {
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) n += countFiles(full);
    else if (statSync(full).isFile()) n++;
  }
  return n;
}

/**
 * Every directory here that is its own npm package with its own lock file.
 *
 * Shallow on purpose: applications live a few levels down, and walking the whole tree
 * would find fixtures and vendored copies that nobody wants installed.
 */
function packageDirs(root, depth = 0) {
  const found = [];
  if (existsSync(join(root, 'package.json')) && existsSync(join(root, 'package-lock.json'))) {
    found.push(root);
  }
  if (depth >= 4) return found;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    found.push(...packageDirs(join(root, entry.name), depth + 1));
  }
  return found;
}

/** A branch name has to survive being a directory name and a database directory. */
const slug = (s) => s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

/**
 * Carry the settings that are shared rather than per-agent out of the developer's own
 * `.env`: the Jellyfin credentials and anything else this repository needs to talk to a
 * central service. They are never stored in the harness and never committed.
 */
function sharedEnvLines(repoPath) {
  const source = join(repoPath, '.env');
  if (!existsSync(source)) return { lines: [], found: false };
  const keep = /^(JELLYFIN_|REPORT_|HOSTNAME=|VIDEO_ENGINE_)/;
  const lines = readFileSync(source, 'utf8').split(/\r?\n/)
    .filter((l) => keep.test(l.trim()));
  return { lines, found: lines.length > 0 };
}

/**
 * The ports this checkout's Playwright configs will serve on.
 *
 * Mirrors the derivation in `playwright.config.mjs`: a hash of the config file's own
 * absolute path. Duplicated deliberately and narrowly -- the alternative is importing an
 * application's config from the workspace tool, which couples them far worse.
 */
function playwrightPorts(root) {
  const ports = [];
  for (const dir of packageDirs(root)) {
    const cfg = join(dir, 'playwright.config.mjs');
    if (!existsSync(cfg)) continue;
    const hash = createHash('sha1').update(cfg).digest('hex').slice(0, 6);
    ports.push(8100 + (parseInt(hash, 16) % 700));
  }
  return ports;
}

/** What is listening on a port, and who owns it. Windows and POSIX differ; both are tried. */
function listenerPid(port) {
  if (process.platform === 'win32') {
    const r = spawnSync('powershell', ['-NoProfile', '-Command',
      `(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`],
      { encoding: 'utf8' });
    const pid = Number((r.stdout || '').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }
  const r = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  const pid = Number(String(r.stdout || '').match(/[0-9]+/) || [0]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function stopListener(port) {
  const pid = listenerPid(port);
  if (!pid) return false;
  if (process.platform === 'win32') {
    spawnSync('powershell', ['-NoProfile', '-Command', `Stop-Process -Id ${pid} -Force`], { stdio: 'ignore' });
  } else {
    spawnSync('kill', ['-9', String(pid)], { stdio: 'ignore' });
  }
  return true;
}

/**
 * Run one `marp db` verb against a named database, and say whether it worked.
 *
 * The platform split is the same one `db(a, …)` makes further down; this one
 * takes the parts rather than an agent record, because `start` is building that
 * record and does not have one yet.
 */
function dbVerb(dbPort, name, verb, extra = []) {
  const win = process.platform === 'win32';
  const script = join(UMBRELLA, 'scripts', win ? 'db.ps1' : 'db.sh');
  const args = win
    ? ['-NoProfile', '-File', script, verb, '-Port', String(dbPort), '-DataDirName', name, ...extra]
    : [script, verb, '--port', String(dbPort), '--data-dir', name, ...extra];
  return spawnSync(win ? 'powershell' : 'sh', args, { stdio: 'inherit' }).status === 0;
}

/**
 * Give this agent's database the published test corpus.
 *
 * An isolated copy used to come up with an empty schema, which is a working
 * install and a useless workspace: no observations means no mosaic, so an agent
 * sent to work on the reviewer opened it to nothing and had no way to tell
 * whether that was the bug. It now starts with what a developer sees.
 *
 * Three steps and the order matters. `pg_restore` drops every table and
 * recreates them from the dump — including `SequelizeMeta` — so a load moves the
 * schema *back* to whatever the dump was taken at. The migrations run again
 * afterwards to bring it forward, and that is a no-op whenever the dump is
 * current.
 *
 * `--thumbnail-dir` is not optional here. The pictures belong to the database
 * that names them, and without it the load replaces the directory this agent's
 * parent checkout is using (MARP_API#132).
 *
 * Never fatal. An agent with an empty database is worth having; an agent that
 * failed to be created is not.
 */
function loadCorpus(dbPort, name, dir) {
  const win = process.platform === 'win32';
  const flag = (n, v) => (win ? [`-${n[0].toUpperCase()}${n.slice(1)}`, v] : [`--${n}`, v]);

  step('Its test corpus');
  if (!dbVerb(dbPort, name, 'fetch')) {
    warn('no corpus fetched; this agent starts with an empty database');
    console.log(dim('      marp db fetch   then   marp db load <dump> <tiles> --apply'));
    return false;
  }

  const root = join(UMBRELLA, 'MARP_API', '.marp', 'local', 'corpus');
  const newest = existsSync(root)
    ? readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory()).map((e) => e.name).sort().pop()
    : null;
  if (!newest) { warn('no dump on disk after fetching; empty database'); return false; }

  const dump = join(root, newest, 'corpus.dump');
  const tiles = join(root, newest, 'observation-thumbnails');
  /* Its own storage/, matching the THUMBNAIL_STORAGE_DIR this agent's .env names.
     `start` deliberately does not copy the parent's tiles in, because a load
     replaces this directory wholesale anyway. */
  const here = join(dir, 'storage', 'observation-thumbnails');

  const applied = win
    ? dbVerb(dbPort, name, 'load', [dump, tiles, '-Apply', ...flag('thumbnailDir', here)])
    : dbVerb(dbPort, name, 'load', [dump, tiles, '--apply', ...flag('thumbnail-dir', here)]);
  if (!applied) { warn('the corpus did not load; this agent has an empty database'); return false; }

  // Forward again, past whatever landed since the dump was taken.
  if (!dbVerb(dbPort, name, 'up', win ? ['-Quiet'] : [])) {
    warn('corpus loaded but the migrations did not run; run `marp db up` for it');
    return false;
  }
  ok(`corpus ${newest} loaded`);
  return true;
}

/* --------------------------------------------------------------------- start */

/**
 * Give a working copy its own ports, its own database and its own `.env`.
 *
 * **Split out of `start` because `start` is not the only way a working copy appears.**
 * A desktop-app worktree, a `git worktree add` by hand, or a second clone all produce a
 * perfectly good checkout with no `.marp-agent.json` and no `.env` of its own -- so it
 * falls back to `.env.example`, which names the shared development database on 5432.
 * Two agents then migrate and test against one database without either being told, which
 * is how a `SequelizeMeta` row for a migration file that does not exist in this checkout
 * turned up on 2026-10-20 and broke `db:migrate:undo`.
 *
 * Idempotent in the way that matters: it refuses rather than overwriting an `.env` that
 * already names a port of its own, because that file is the only record of which database
 * holds this copy's work.
 *
 * @param {Object} options
 * @param {string} options.dir - The working copy.
 * @param {string} options.name - Its workspace name, used for the data directory.
 * @param {string} options.branch - The branch it is on.
 * @param {Object} options.entry - Its `services/repos.yml` entry.
 * @param {string} options.repoPath - The main checkout, to carry shared settings from.
 * @returns {Promise<{apiPort: number, dbPort: ?number}>} The ports it was given.
 */
async function provision({ dir, name, branch, entry, repoPath }) {
  /* An `.env` naming a port that is not the shared 5432 is this copy's own, and it is
     the only record of which database holds its work. Overwriting it would strand that
     work in a database nothing points at any more. */
  const envPath = join(dir, '.env');
  if (existsSync(envPath)) {
    const current = readFileSync(envPath, 'utf8');
    const port = (current.match(/^DB_PORT\s*=\s*(\d+)/m) || [])[1];
    if (port && port !== String(SHARED_DB_PORT)) {
      fail(`${dir} already has its own database on 127.0.0.1:${port}. Nothing changed.`);
      process.exit(1);
    }
  }

  /* Ports first, so the .env below is written once and is correct. */
  const taken = new Set(readAgents().flatMap((a) => [a.apiPort, a.dbPort]));
  const apiPort = await freePort(API_BASE, taken);
  const needsDb = existsSync(join(dir, 'scripts', 'init-database.js'));
  const dbPort = needsDb ? await freePort(DB_BASE, taken) : null;

  /* The app's Playwright config derives its own port from the config file's path, so
     record it here too -- otherwise nothing but that config knows the number, and a
     server left behind on it cannot be found again. */
  const testPorts = playwrightPorts(dir);
  const meta = {
    name, repo: entry.name, directory: entry.directory, branch,
    apiPort, dbPort, testPorts, created: new Date().toISOString(),
  };
  writeFileSync(join(dir, '.marp-agent.json'), JSON.stringify(meta, null, 2) + '\n');
  ok(`api port ${apiPort}${dbPort ? `, database port ${dbPort}` : ''}`);

  if (needsDb) {
    step('Its own database');
    const script = process.platform === 'win32' ? 'db.ps1' : 'db.sh';
    const args = process.platform === 'win32'
      ? ['-NoProfile', '-File', join(UMBRELLA, 'scripts', script), 'up', '-Port', String(dbPort), '-DataDirName', name, '-Quiet']
      : [join(UMBRELLA, 'scripts', script), 'up', '--port', String(dbPort), '--data-dir', name];
    const cmd = process.platform === 'win32' ? 'powershell' : 'sh';
    const r = spawnSync(cmd, args, { stdio: 'inherit' });
    if (r.status !== 0) {
      warn('the database did not come up; the working copy is fine, fix the database and rerun `marp db up` for it');
    } else {
      ok(`database on 127.0.0.1:${dbPort}`);
      loadCorpus(dbPort, name, dir);
    }

    step('.env');
    const shared = sharedEnvLines(repoPath);
    const env = [
      '# Written by `marp agent start`. Never commit this file.',
      '#',
      '# This agent has its own database and its own API port so it cannot collide with',
      '# another agent, or with your own development server. Jellyfin is deliberately NOT',
      '# per-agent: everything points at the central MARP media server.',
      '',
      'NODE_ENV=development',
      `PORT=${apiPort}`,
      '',
      'DB_HOST=127.0.0.1',
      `DB_PORT=${dbPort}`,
      'DB_NAME=mare_v1',
      'DB_USER=marp_user',
      'DB_PASSWORD=marp_dev_password',
      'DB_DIALECT=postgres',
      '',
      /*
       * Where this workspace's observation thumbnails live (MARP_API#132).
       *
       * It is the value marp-api would default to anyway, and writing it is still
       * worth doing: `observation_thumbnails` records a filename while the JPEG
       * lives on disk, so the rows and the files are one corpus — and anything
       * that moves them has to be told which directory goes with which database.
       * `marp db load` now refuses to touch a second database's pictures unless it
       * is given that directory, and this is the line that answers it.
       *
       * **Relative, not absolute.** marp-api resolves a relative value against its
       * own repository root, so a workspace that is moved or copied still finds
       * its own pictures; an absolute path baked in at creation time would point
       * at wherever it used to be.
       */
      '# This workspace has its own thumbnails, under its own storage/.',
      'THUMBNAIL_STORAGE_DIR=storage/observation-thumbnails',
      '',
      /* Two copies must never share files, and nothing here needs a file server, so an
         agent's MARP keeps its own. A task about the file server sets one up by hand. */
      '# No file server: this workspace keeps map tiles in its own storage/.',
      '',
      `AUTH_SESSION_SECRET=agent-${slug(branch)}-${Math.random().toString(36).slice(2, 12)}`,
      '',
    ];
    if (shared.found) {
      env.push('# Carried over from your own .env: the central services, not per-agent.', ...shared.lines, '');
      ok(`${shared.lines.length} shared settings carried over (Jellyfin and friends)`);
    } else {
      warn(`no ${entry.directory}/.env to carry Jellyfin settings from — routes that resolve media will not work`);
    }
    writeFileSync(join(dir, '.env'), env.join('\n'));
    ok('.env written');
  }

  /* The file server's own repository: its own ports, key and data folder, so an agent
     working on it never touches the one in use. */
  if (entry.name === 'marp-file-server' && !existsSync(envPath)) {
    step('.env');
    let text = readFileSync(join(dir, '.env.example'), 'utf8');
    const enginePort = 22000 + (apiPort - API_BASE) * 10;
    for (const [key, value] of Object.entries({
      MARP_URL: 'http://127.0.0.1:3000', MARP_FILES_KEY: randomBytes(32).toString('hex'),
      MARP_FILES_DATA: './data', MARP_FILES_PORT: apiPort, MARP_FILES_ENGINE_PORT: enginePort,
    })) text = writeSetting(text, key, value);
    writeFileSync(envPath, text);
    ok(`file server port ${apiPort}, engine ports from ${enginePort}, files in its own data/`);
  }

  return { apiPort, dbPort };
}

async function start(repoName, branch) {
  const entry = readRegistry().find((e) => e.name === repoName || e.directory === repoName);
  if (!entry) { fail(`${repoName} is not in services/repos.yml`); process.exit(2); }

  const repoPath = join(UMBRELLA, entry.directory);
  if (!existsSync(join(repoPath, '.git'))) {
    fail(`${entry.directory} is not cloned. Run: marp clone ${entry.name}`);
    process.exit(2);
  }

  const name = `${entry.directory}--${slug(branch)}`;
  const dir = join(ROOT, name);
  if (existsSync(dir)) { fail(`${dir} already exists. Use: marp agent remove ${branch}`); process.exit(1); }

  const base = entry.default_branch || 'develop';
  step(`${entry.name}: ${branch} from origin/${base}`);

  git(['fetch', 'origin', base], repoPath);
  mkdirSync(ROOT, { recursive: true });
  const add = git(['worktree', 'add', '-b', branch, dir, `origin/${base}`], repoPath);
  if (add.status !== 0) { fail((add.stderr || '').trim()); process.exit(1); }
  ok(dir);

  await provision({ dir, name, branch, entry, repoPath });

  /*
   * Runtime directories that are git-ignored, so a fresh copy gets the empty shell.
   *
   * `storage/` is the one that bites: 646 species pictures live there as files, and the
   * database only holds their names. `db up` builds the schema by driving the *main*
   * checkout, so the migration that imports those files copies them into that checkout's
   * storage, never the agent's. The result was four tests failing in an isolated copy that
   * pass everywhere else — and failing for a reason that looks nothing like the cause.
   *
   * Copied rather than linked: an agent that writes a picture should not be writing into
   * somebody else's working copy, which is the whole point of the isolation.
   *
   * `observation-thumbnails/` is skipped, and it is the largest thing in there — 26 MB,
   * 2,079 files. Copying them would be wasted twice over: `loadCorpus` runs a few steps
   * below, and `replaceThumbnails` empties this directory before filling it from the
   * dump — so anything copied here is deleted unread. They were also actively harmful
   * once: `holdsCorpus` counted files rather than rows, so a provably empty second
   * database refused a load because of pictures belonging to a different one.
   */
  for (const runtime of ['storage']) {
    const from = join(repoPath, runtime);
    if (!existsSync(from)) continue;
    step(`${runtime}/`);
    try {
      cpSync(from, join(dir, runtime), {
        recursive: true,
        force: true,
        filter: (source) => !source.split(/[\\/]/).includes('observation-thumbnails'),
      });
      const files = countFiles(join(dir, runtime));
      ok(`${files} file${files === 1 ? '' : 's'} copied — git-ignored, so a clone does not bring them`);
    } catch (error) {
      warn(`could not copy ${runtime}/: ${error.message}`);
    }
  }

  /*
   * Dependencies, including the nested packages.
   *
   * `npm ci` at the root installs the root only. marp-api's frontend applications are
   * separate packages with their own lock files -- deliberately, so one can be extracted
   * later -- and an agent that starts work on an application finds no node_modules and no
   * test runner. That was the first thing to go wrong the first time this was used.
   */
  for (const pkgDir of packageDirs(dir)) {
    const where = pkgDir === dir ? 'root' : relative(dir, pkgDir).split(sep).join('/');
    step(`Dependencies (${where})`);
    const r = spawnSync('npm', ['ci'], { cwd: pkgDir, stdio: 'inherit', shell: true });
    if (r.status !== 0) warn(`npm ci failed in ${where} — run it yourself`);
    else ok('installed');
  }

  mkdirSync(join(dir, '.marp'), { recursive: true });
  const template = join(UMBRELLA, '.marp', 'task.template.md');
  if (existsSync(template) && !existsSync(join(dir, '.marp', 'task.md'))) {
    writeFileSync(join(dir, '.marp', 'task.md'), readFileSync(template, 'utf8'));
    ok('.marp/task.md seeded — fill it in; the G1 gate blocks edits until its assumptions are answered');
  }

  console.log('');
  console.log(cyan('  Ready. From that directory:'));
  console.log(`    npm run dev            ${dim(`# http://localhost:${apiPort}`)}`);
  console.log(`    npm test               ${dim(dbPort ? `# against its own database on ${dbPort}` : '# no database needed here')}`);
  console.log('');
  console.log(dim(`  On another machine, clone the repository and check out ${branch} instead;`));
  console.log(dim('  the model is the same and `marp agent env` prints these settings.'));
}

/* ---------------------------------------------------------------- list / env */

/**
 * Which of an agent's ports something is actually listening on.
 *
 * Listening, not the presence of a lock file. A database killed without a clean
 * shutdown leaves `postmaster.pid` behind, so the file says "running" long after
 * nothing is — which is how a survey of this workspace reported eleven live
 * servers when three were up.
 */
function running(a) {
  return [a.apiPort, a.dbPort, ...(a.testPorts || [])]
    .filter(Boolean)
    .filter((p) => listenerPid(p));
}

function list() {
  const agents = readAgents();
  step('Agents');
  if (!agents.length) { ok('none set up'); return; }

  let live = 0;
  for (const a of agents) {
    const up = running(a);
    if (up.length) live += 1;
    console.log(`  ${cyan(a.branch)}  ${a.repo}${up.length ? `  ${cyan('running')}` : ''}`);
    console.log(`    ${a.dir}`);
    console.log(`    api ${a.apiPort}${a.dbPort ? `, database ${a.dbPort}` : ''}   ${dim(a.created.slice(0, 16).replace('T', ' '))}`);
    if (up.length) console.log(`    ${dim(`listening on ${up.join(', ')}`)}`);
  }

  /* Said here because this listing is where somebody looks, and a server nobody
     remembers starting is the thing that gets adopted by another checkout's tests. */
  if (live) {
    console.log('');
    console.log(dim(`  ${live} still running. Stop them when the work is done:`));
    console.log(dim('      marp agent stop <branch>      one of them'));
    console.log(dim('      marp agent stop --all         every one'));
  }
}

function find(branch) {
  const a = readAgents().find((x) => x.branch === branch || x.name === branch);
  if (!a) { fail(`no agent for "${branch}". See: marp agent list`); process.exit(2); }
  return a;
}

function env(branch) {
  const a = find(branch);
  const path = join(a.dir, '.env');
  if (existsSync(path)) { process.stdout.write(readFileSync(path, 'utf8')); return; }
  console.log(`PORT=${a.apiPort}`);
  if (a.dbPort) console.log(`DB_HOST=127.0.0.1\nDB_PORT=${a.dbPort}\nDB_NAME=mare_v1`);
  /* The fallback for a workspace whose .env is gone, so it has to say the same
     things `start` writes — including which thumbnails go with that database,
     which is what `marp db load --thumbnail-dir` has to be told. */
  console.log('THUMBNAIL_STORAGE_DIR=storage/observation-thumbnails');
}

/* -------------------------------------------------------------- stop / remove */

function db(a, command) {
  if (!a.dbPort) return;
  const win = process.platform === 'win32';
  const script = join(UMBRELLA, 'scripts', win ? 'db.ps1' : 'db.sh');
  const args = win
    ? ['-NoProfile', '-File', script, command, '-Port', String(a.dbPort), '-DataDirName', a.name]
    : [script, command, '--port', String(a.dbPort), '--data-dir', a.name];
  spawnSync(win ? 'powershell' : 'sh', args, { stdio: 'inherit' });
}

/**
 * Stop everything this agent left running.
 *
 * A server outliving the work that started it is not untidiness. One left running in a
 * different checkout was adopted by another workspace's browser tests, which then graded
 * that checkout's code for an hour without saying so.
 */
function stopServers(a) {
  const ports = [a.apiPort, ...(a.testPorts || [])].filter(Boolean);
  const stopped = ports.filter((p) => stopListener(p));
  if (stopped.length) ok(`stopped servers on ${stopped.join(', ')}`);
  return stopped.length;
}

function stopOne(a) {
  step(`Stopping ${a.branch}`);
  stopServers(a);
  db(a, 'down');
  ok('database stopped; the working copy and the branch are untouched');
}

function stop(branch) {
  stopOne(find(branch));
}

/**
 * Stop every agent, and say how many there were.
 *
 * `stop <branch>` has always existed and it is the one nobody runs: a finished
 * agent leaves a server behind and the next person has no idea which of a dozen
 * branches owns it. This is the command you can run without knowing that.
 *
 * Idempotent, and quiet about the ones already down — the point is to finish with
 * nothing running, not to report on each.
 */
function stopAll() {
  const agents = readAgents();
  if (!agents.length) { step('Agents'); ok('none set up'); return; }

  const live = agents.filter((a) => running(a).length);
  if (!live.length) {
    step('Agents');
    ok(`none of the ${agents.length} are running`);
    return;
  }

  for (const a of live) stopOne(a);
  ok(`${live.length} of ${agents.length} stopped; the working copies and branches are untouched`);
}

function remove(branch) {
  const a = find(branch);
  step(`Removing ${a.branch}`);
  stopServers(a);
  db(a, 'destroy');

  const repoPath = join(UMBRELLA, a.directory);
  const r = git(['worktree', 'remove', '--force', a.dir], repoPath);
  if (r.status !== 0) {
    warn((r.stderr || '').trim());
    try { rmSync(a.dir, { recursive: true, force: true }); } catch { /* held open */ }
  }
  git(['worktree', 'prune'], repoPath);

  // The branch is deliberately kept. Removing a working copy is tidying up; deleting a
  // branch is throwing work away, and the two should never be the same command.
  ok(`working copy gone. The branch ${a.branch} is kept — delete it yourself if it is finished.`);
}

/**
 * Give an existing working copy its own database, ports and `.env`.
 *
 * `start` creates a working copy and provisions it in one go. **Nothing provisioned a
 * copy that already existed**, and copies arrive other ways all the time -- the desktop
 * app makes a git worktree per session, somebody runs `git worktree add`, somebody
 * clones twice. Those get no `.marp-agent.json` and no `.env`, so marp-api falls back to
 * `.env.example` and every one of them talks to the shared development database on
 * 127.0.0.1:5432.
 *
 * Nothing said so. Two agents migrated the same database on 2026-10-20 -- one of them
 * left a `SequelizeMeta` row naming a migration file the other did not have, which broke
 * `db:migrate:undo` with an error about a missing file rather than about a shared
 * database. That is the failure this command exists to prevent, and `marp harness check`
 * now reports the condition rather than waiting for it to surface as something else.
 *
 * @param {string} [where] - The working copy. Defaults to the current directory.
 * @returns {Promise<void>}
 */
async function adopt(where) {
  const dir = resolve(where || process.cwd());

  if (!existsSync(join(dir, '.git'))) {
    fail(`${dir} is not a git working copy.`);
    process.exit(2);
  }

  if (existsSync(join(dir, '.marp-agent.json'))) {
    fail(`${dir} was already set up by \`marp agent start\`. Nothing changed.`);
    process.exit(1);
  }

  /* Which repository this is, so the shared settings come from the right main checkout
     and the data directory is named the way `start` would have named it. */
  const entry = readRegistry().find((e) => existsSync(join(dir, '.git'))
    && basename(dir).startsWith(`${e.directory}--`));

  if (!entry) {
    fail(`${basename(dir)} does not start with a registry directory name, so which repository `
      + 'it is cannot be told. Rename it <DIRECTORY>--<branch>, or use `marp agent start`.');
    process.exit(2);
  }

  const repoPath = join(UMBRELLA, entry.directory);
  const branch = (git(['rev-parse', '--abbrev-ref', 'HEAD'], dir).stdout || '').trim() || 'unknown';
  const name = basename(dir);

  step(`${entry.name}: adopting ${name} on ${branch}`);

  const { apiPort, dbPort } = await provision({ dir, name, branch, entry, repoPath });

  ok(`adopted. Its API is ${apiPort}${dbPort ? ` and its database is 127.0.0.1:${dbPort}` : ''}.`);
  console.log(dim('  Restart anything that was already running here: it is holding the old settings.'));
}

/* ------------------------------------------------------------------ dispatch */

const [sub, ...rest] = process.argv.slice(2);

if (sub === 'start') {
  const [repo, branch] = rest;
  if (!repo || !branch) { fail('usage: marp agent start <repo> <branch>'); process.exit(2); }
  await start(repo, branch);
} else if (sub === 'list' || !sub) {
  list();
} else if (sub === 'adopt') {
  await adopt(rest[0]);
} else if (sub === 'env') {
  if (!rest[0]) { fail('usage: marp agent env <branch>'); process.exit(2); }
  env(rest[0]);
} else if (sub === 'stop') {
  if (rest[0] === '--all' || rest[0] === '-a') { stopAll(); }
  else if (!rest[0]) { fail('usage: marp agent stop <branch> | --all'); process.exit(2); }
  else { stop(rest[0]); }
} else if (sub === 'remove') {
  if (!rest[0]) { fail('usage: marp agent remove <branch>'); process.exit(2); }
  remove(rest[0]);
} else {
  fail(`unknown: marp agent ${sub}`);
  console.log(dim('  start | adopt | list | env | stop [--all] | remove'));
  process.exit(2);
}

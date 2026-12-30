/**
 * `marp files` -- the MARP File Server, for development and for a deployment.
 *
 * It holds MARP's large files so the API does not have to (marp-file-server). This connects
 * the two: the key they share, and the address each has for the other.
 *
 *   marp files setup      connect it. Changes nothing already set. On a machine of its own it also
 *                         starts it, and has it start with the computer. That is all there is to do
 *   marp files up         start it, and wait until it answers
 *   marp files down       stop it. No files are touched
 *   marp files status     whether it is up, and what it holds
 *   marp files check      what `marp doctor` asks: is it set up, and do both sides agree?
 *   marp files service    install | status | remove -- start it with the computer. Installing asks
 *                         you to allow it, once
 *   marp files copy-tiles copy the map tiles MARP already has over to it
 *   marp files marps      the MARPs it works for. `marps add <address>` joins it to one more,
 *                         and `marps phone <id> on|off` says whether it phones home
 *
 * For a file server on its own machine, `setup` takes:
 *
 *   --marp-url <address>  where MARP is. It joins by itself, and waits on MARP's admin page
 *   --host <address>      what to listen on, such as 0.0.0.0
 *   --cert <file> --cert-key <file>   only if you have one. Otherwise it makes its own
 *   --data <folder>       where the files go
 *   --copies <folder>     a folder on another disk, for second copies of originals
 *   --port <number>       default 3100
 *   --no-service          do not start it, or have it start with the computer
 *
 * One implementation, called by marp.ps1 and marp.sh, rather than one of each: it is all
 * settings files and one HTTP request. **The key is never printed.**
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { UMBRELLA, cyan, dim, fail, ok, step, warn } from './harness/lib.mjs';

/** One setting from a .env file. Commented-out lines do not count. */
export function readSetting(text, name) {
  // The last one wins, as it does for the programs that read these files.
  const found = [...text.matchAll(new RegExp(`^[ \\t]*${name}[ \\t]*=[ \\t]*(.*?)[ \\t]*$`, 'gm'))].at(-1);
  return found && found[1] ? found[1].replace(/^(["'])(.*)\1$/, '$2') : null;
}

/** The text with one setting changed, or added at the end. Every other line is left alone. */
export function writeSetting(text, name, value) {
  const line = new RegExp(`^[ \\t]*${name}[ \\t]*=.*$`, 'm');
  if (line.test(text)) return text.replace(line, () => `${name}=${value}`);
  return `${text.replace(/\s*$/, '')}\n${name}=${value}\n`;
}

/**
 * The key both sides should have, or why there is none.
 *
 * An existing key is always kept: changing it on one side only would cut MARP off from its
 * files, and the other side may be on another machine.
 */
export function chooseKey(serverKey, apiKey, make = () => randomBytes(32).toString('hex')) {
  if (serverKey && apiKey && serverKey !== apiKey) return { problem: 'MARP and the file server have different keys (MARP_FILES_KEY in each .env). Make them the same.' };
  return { key: serverKey || apiKey || make(), made: !serverKey && !apiKey };
}

export function places(root = UMBRELLA) {
  const server = join(root, 'marp-file-server');
  const api = join(root, 'MARP_API');
  return { server, api, serverEnv: join(server, '.env'), apiEnv: join(api, '.env') };
}

const readText = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

/** Where the file server is and how to talk to it, from its own .env. */
export function connection({ server, serverEnv }) {
  const text = readText(serverEnv);
  const get = (name) => readSetting(text, name);
  const host = get('MARP_FILES_HOST') || '127.0.0.1';
  const data = get('MARP_FILES_DATA') || './data';
  const reach = ['0.0.0.0', '::', 'localhost'].includes(host) ? '127.0.0.1' : host;
  return {
    port: Number(get('MARP_FILES_PORT') || 3100), secure: Boolean(get('MARP_FILES_TLS_CERT')) || !['127.0.0.1', '::1', 'localhost'].includes(host), reach, key: get('MARP_FILES_KEY'),
    marpUrl: get('MARP_URL'), copies: get('MARP_FILES_COPY_DIR'), data: isAbsolute(data) ? data : resolve(server, data),
  };
}

const addressOf = (at) => `${at.secure ? 'https' : 'http'}://${at.reach}:${at.port}`;

/** Asks the file server on this machine something. Null when nothing answers. */
function ask(at, path) {
  return new Promise((done) => {
    // Only ever this machine, so its certificate being for another name does not matter.
    const req = (at.secure ? https : http).request({ host: at.reach, port: at.port, path, timeout: 5000, rejectUnauthorized: false, headers: path === '/healthz' ? {} : { 'x-marp-files-key': at.key } }, async (res) => {
      let text = '';
      for await (const chunk of res) text += chunk;
      try { done({ status: res.statusCode, body: JSON.parse(text) }); } catch { done({ status: res.statusCode, body: null }); }
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(null));
    req.end();
  });
}
/** `up`, `down`, or `other` when the port is answered by something that is not this file server. */
async function stateOf(at) {
  const health = await ask(at, '/healthz');
  if (health === null) return 'down';
  // Asked with the key, because another workspace's file server looks just the same without it.
  const status = await ask(at, '/v1/status');
  if (status?.status === 200) return health.status === 200 ? 'up' : 'down';
  return 'other';
}
const taken = (at) => `Something else is using port ${at.port}, perhaps another workspace's file server. Choose another with: marp files setup --port <number>`;

function present(at) {
  if (existsSync(join(at.server, 'package.json'))) return true;
  fail('marp-file-server is not cloned. Run: marp clone marp-file-server');
  return false;
}

/* -------------------------------------------------------------------- setup */

export function setup(at, options = {}) {
  if (!present(at)) return 1;

  const already = readText(at.serverEnv);
  const before = addressOf(connection(at));
  const api = existsSync(join(at.api, 'package.json')) && existsSync(at.apiEnv) ? readText(at.apiEnv) : null;
  const { key, made, problem } = chooseKey(readSetting(already, 'MARP_FILES_KEY'), api === null ? null : readSetting(api, 'MARP_FILES_KEY'));
  if (problem) { fail(problem); return 1; }

  let text = already || readFileSync(join(at.server, '.env.example'), 'utf8');
  /* What was asked for is set. What was not is filled in only where there is nothing, so
     running this again never undoes somebody's settings. */
  const wanted = {
    MARP_URL: [options['marp-url'], `http://127.0.0.1:${(api !== null && readSetting(api, 'PORT')) || 3000}`],
    MARP_FILES_DATA: [options.data, './data'],
    MARP_FILES_HOST: [options.host], MARP_FILES_PORT: [options.port],
    MARP_FILES_TLS_CERT: [options.cert], MARP_FILES_TLS_KEY: [options['cert-key']],
    MARP_FILES_COPY_DIR: [options.copies],
  };
  for (const [name, [asked, otherwise]] of Object.entries(wanted)) {
    const value = asked ?? (readSetting(text, name) === null ? otherwise : undefined);
    if (value !== undefined) text = writeSetting(text, name, value);
  }
  // Another port means another file server is here, whose engine has the usual ports.
  const port = Number(options.port);
  if (port && port !== 3100 && readSetting(text, 'MARP_FILES_ENGINE_PORT') === null) text = writeSetting(text, 'MARP_FILES_ENGINE_PORT', 21330 + ((port % 1000) * 10));
  text = writeSetting(text, 'MARP_FILES_KEY', key);
  if (text !== already) {
    if (already) copyFileSync(at.serverEnv, `${at.serverEnv}.bak`);
    writeFileSync(at.serverEnv, text, { mode: 0o600 });
  }
  ok(made ? 'a key made for MARP and the file server to share' : 'the key they share was already there, left alone');

  const now = connection(at);
  if (api === null) {
    if (['127.0.0.1', '::1', 'localhost'].includes(readSetting(text, 'MARP_FILES_HOST') || '127.0.0.1')) warn('it listens to this computer only. For a MARP on another one: marp files setup --host 0.0.0.0');
    ok(`it will join ${now.marpUrl} when it starts. Then, on MARP's admin page under File storage, choose Use`);
    return 0;
  }
  /* An address MARP already has may be another machine's, so only this one's is changed. */
  const url = readSetting(api, 'MARP_FILES_URL');
  let next = url && url !== before ? api : writeSetting(api, 'MARP_FILES_URL', addressOf(now));
  next = writeSetting(next, 'MARP_FILES_KEY', key);
  if (next !== api) {
    copyFileSync(at.apiEnv, `${at.apiEnv}.bak`);
    writeFileSync(at.apiEnv, next);
  }
  ok(`MARP keeps files at ${readSetting(next, 'MARP_FILES_URL')}`);
  return 0;
}

/* -------------------------------------------------------------- up and down */

/**
 * Starts it on its own, so that closing this window does not stop it. It writes its own log.
 *
 * On Windows it goes through Start-Process. Anything started directly keeps hold of this
 * program's output, and whoever is reading that -- `marp setup` does -- waits for ever.
 */
function launch({ server }) {
  // The keeper starts it, starts it again, and updates it. One from before that has none.
  const keeper = join(server, 'src', 'keeper.js');
  const args = [existsSync(keeper) ? keeper : join(server, 'src', 'main.js'), '--log'];
  if (process.platform !== 'win32') {
    const child = spawn(process.execPath, args, { cwd: server, detached: true, stdio: 'ignore' });
    child.unref();
    return child.pid;
  }
  const quoted = (text) => `'${text.replace(/'/g, "''")}'`;
  const { stdout } = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `(Start-Process -PassThru -WindowStyle Hidden -WorkingDirectory ${quoted(server)} -FilePath ${quoted(process.execPath)} -ArgumentList ${quoted(`"${args[0]}" --log`)}).Id`], { encoding: 'utf8', windowsHide: true });
  return Number(stdout.trim());
}

async function up(at) {
  if (!present(at)) return 1;
  const now = connection(at);
  if (!now.key) { fail('It is not set up yet. Run: marp files setup'); return 1; }
  const before = await stateOf(now);
  if (before === 'up') { ok(`already running at ${addressOf(now)}`); return 0; }
  if (before === 'other') { fail(taken(now)); return 1; }

  mkdirSync(now.data, { recursive: true });
  const log = join(now.data, 'server.log');
  const pid = launch(at);
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 240 && alive(); i += 1) {
    if (await stateOf(now) === 'up') { ok(`running at ${addressOf(now)}`); console.log(dim(`         its log is ${log}`)); return 0; }
    await sleep(500);
  }
  fail(alive() ? 'It did not answer within two minutes.' : 'It stopped straight away. Its log says:');
  const said = readText(log).trimEnd().split('\n').slice(-8);
  for (const line of said) console.log(dim(`         ${line}`));
  return 1;
}

/** A process's command line, or null when it is not running. */
function commandLine(pid) {
  if (!Number.isInteger(pid)) return null;
  if (process.platform !== 'win32') return spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout?.trim() || null;
  return spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { encoding: 'utf8', windowsHide: true }).stdout?.trim() || null;
}

async function down(at) {
  if (!present(at)) return 1;
  const now = connection(at);
  const read = (name) => { try { return JSON.parse(readFileSync(join(now.data, name), 'utf8')); } catch { return null; } };
  const service = isService(at);

  // What looks after it goes first, or it would start it again. The file server then ends by itself.
  const kept = read('keeper.json');
  const keeper = () => /keeper\.js/.test(commandLine(kept?.pid) || '');
  const had = Boolean(kept) && keeper();
  if (had) {
    // This is how it is asked to: Windows can only cut a program off.
    writeFileSync(join(now.data, 'stop'), '');
    for (let i = 0; i < 180 && existsSync(join(now.data, 'keeper.json')); i += 1) await sleep(500);
    if (keeper()) process.kill(kept.pid, 'SIGKILL');
  }
  const stopped = () => { ok('stopped. Its files are untouched'); if (service) warn('it is a service here, so it starts again within a minute. To stop it for good: marp files service remove'); return 0; };
  const running = read('running.json');
  if (!running) { if (had) return stopped(); ok('it is not running'); return 0; }

  /* Matched on what they are, not only on their numbers: a number can since have gone to
     something else, and that must not be what gets stopped. */
  const server = () => /main\.js/.test(commandLine(running.server) || '');
  const engine = () => (commandLine(running.engine) || '').includes('-dir=') && (commandLine(running.engine) || '').includes(join(now.data, 'files'));
  if (!server() && !engine()) { ok('it is not running'); return 0; }
  if (server()) process.kill(running.server, 'SIGTERM');
  // On Linux it stops its engine itself. Windows ends it there and then, so the engine is left.
  for (let i = 0; i < (process.platform === 'win32' ? 4 : 60) && (server() || engine()); i += 1) await sleep(500);
  if (engine()) process.kill(running.engine, 'SIGKILL');
  if (server()) { fail(`It would not stop (process ${running.server}).`); return 1; }
  rmSync(join(now.data, 'running.json'), { force: true }); // Windows ended it before it could
  return stopped();
}

/* --------------------------------------------------------- status and check */

const size = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${(bytes / 1024 ** 2).toFixed(0)} MB`);

async function status(at) {
  if (!present(at)) return 1;
  const now = connection(at);
  if (!now.key) { warn('not set up. Run: marp files setup'); return 0; }
  const state = await stateOf(now);
  if (state === 'other') { fail(taken(now)); return 1; }
  if (state === 'down') { warn(`not running. It would be at ${addressOf(now)}. Run: marp files up`); return 0; }
  const answer = await ask(now, '/v1/status');
  if (!isService(at)) warn('it does not start with this computer. For that: marp files service install');
  const { version, disk, storage, secondCopy = { state: 'off' } } = answer.body;
  ok(`running at ${addressOf(now)}, version ${version}`);
  ok(`files in ${now.data}, ${size(disk.freeBytes)} free`);
  if (storage.restarts) warn(`its storage engine has been restarted ${storage.restarts} times`);
  if (secondCopy.state === 'off') warn('no second copies of originals. Set them up with: marp files setup --copies <a folder on another disk>');
  else if (secondCopy.state !== 'running') fail(`second copies are not being made: ${secondCopy.reason || secondCopy.state}`);
  else {
    ok(`second copies in ${secondCopy.folder}: ${secondCopy.files} files, ${secondCopy.waiting} waiting`);
    if (secondCopy.sameDisk) warn('the second copies are on the same disk as the files, so one failure takes both');
    if (secondCopy.missing || secondCopy.damaged?.length) fail(`${secondCopy.missing} files are missing and ${secondCopy.damaged.length} damaged. See the README in marp-file-server`);
  }
  for (const kind of (await ask(now, '/v1/kinds')).body.kinds) console.log(`         ${kind.name.padEnd(16)} ${String(kind.files).padStart(8)} files  ${size(kind.bytes).padStart(9)}  ${kind.keep ? 'kept for good' : kind.maxBytes ? `up to ${size(kind.maxBytes)}` : 'can be made again'}`);
  return 0;
}

/** For `marp doctor`. Not being used is not a fault; being half set up is. */
export async function check(at) {
  if (!existsSync(join(at.server, 'package.json'))) { warn('marp-file-server is not cloned, so MARP keeps files itself'); return 0; }
  const now = connection(at);
  const api = readText(at.apiEnv);
  const [url, apiKey] = [readSetting(api, 'MARP_FILES_URL'), readSetting(api, 'MARP_FILES_KEY')];
  if (!now.key && !url) { warn('not set up, so MARP keeps files itself. Run: marp files setup'); return 0; }

  let bad = 0;
  const wrong = (text) => { bad += 1; fail(text); };
  if (Boolean(url) !== Boolean(apiKey)) wrong('MARP has only one of MARP_FILES_URL and MARP_FILES_KEY, so it is keeping files itself');
  if (now.key && apiKey) {
    if (now.key === apiKey) ok('MARP and the file server have the same key');
    else wrong('MARP and the file server have different keys (MARP_FILES_KEY in each .env)');
  } else if (now.key && api) warn('it is set up, but MARP is not using it. Run: marp files setup');
  if (now.key) {
    const state = await stateOf(now);
    if (state === 'up') ok(`running at ${addressOf(now)}`); else if (state === 'other') wrong(taken(now)); else warn('not running. Run: marp files up');
  }
  return bad ? 1 : 0;
}

/* ------------------------------------------------------------------- hand on */

function service(at, args) {
  if (!present(at)) return 1;
  return spawnSync(process.execPath, ['scripts/service.js', ...args], { cwd: at.server, stdio: 'inherit' }).status ?? 1;
}
const isService = (at) => spawnSync(process.execPath, ['scripts/service.js', 'status'], { cwd: at.server, stdio: 'ignore', windowsHide: true }).status === 0;

/** Has it start with the computer, and waits until it runs that way. */
async function looksAfterItself(at) {
  await down(at);                            // one started by hand would be in the way
  if (service(at, ['install']) !== 0) { warn('starting it for now. After a restart of this computer it has to be started by hand, until you run: marp files service install'); return up(at); }
  const now = connection(at);
  for (let i = 0; i < 240; i += 1) {
    if (await stateOf(now) === 'up') { ok(`running at ${addressOf(now)}. It starts with this computer, starts again if it stops, and updates itself from MARP`); return 0; }
    await sleep(500);
  }
  fail(`It did not answer within two minutes. Its logs are keeper.log and server.log in ${now.data}`);
  return 1;
}

function marps(at, args) {
  if (!present(at)) return 1;
  return spawnSync(process.execPath, ['scripts/marps.js', ...args], { cwd: at.server, stdio: 'inherit' }).status ?? 1;
}

function copyTiles(at) {
  const script = join(at.api, 'scripts', 'copy-map-tiles-to-file-server.js');
  if (!existsSync(script)) { fail('This MARP_API has no scripts/copy-map-tiles-to-file-server.js. It needs a newer version.'); return 1; }
  return spawnSync(process.execPath, [script], { cwd: at.api, stdio: 'inherit' }).status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command = 'status', ...rest] = process.argv.slice(2);
  const at = places();
  const help = () => console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, '').trim());
  let code;
  let done = false;
  if (command === 'setup') {
    const text = { type: 'string' };
    try {
      const { values } = parseArgs({ args: rest, options: { 'marp-url': text, host: text, port: text, cert: text, 'cert-key': text, data: text, copies: text, 'no-service': { type: 'boolean' } } });
      step('File server');
      code = setup(at, values);
      // With MARP beside it this is somebody's own computer, and `marp setup` starts it.
      if (code === 0 && !values['no-service'] && !existsSync(at.apiEnv)) { code = await looksAfterItself(at); done = true; }
    } catch (error) { if (!String(error.code).startsWith('ERR_PARSE_ARGS')) throw error; fail(error.message); code = 2; }
  } else if (['up', 'down', 'status', 'check'].includes(command)) {
    if (command !== 'check') step('File server');
    code = await { up, down, status, check }[command](at);
  } else if (command === 'service') code = rest[0] === 'install' ? await looksAfterItself(at) : service(at, rest);
  else if (command === 'marps') code = marps(at, rest);
  else if (command === 'copy-tiles') code = copyTiles(at);
  else if (['help', '--help', '-h'].includes(command)) { help(); code = 0; }
  else { fail(`there is no "marp files ${command}"`); help(); code = 2; }
  if (code === 0 && command === 'setup' && !done) console.log(`\n${cyan('  Start it with:')} marp files up`);
  process.exit(code);
}

#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { promises as fs }   from 'node:fs';
import { join, basename }   from 'node:path';
import process              from 'node:process';

// ---- tracking ----
const STARTED_AT      = new Date();

// ---- config ----
const SOURCE_DATASET  = process.env.SOURCE_DATASET  ?? 'tank/mail';
const SOURCE_SUFFIX   = process.env.SOURCE_SUFFIX   ?? 'daily'
const TARGET_ROOT     = process.env.TARGET_ROOT     ?? '/mnt/backups/zfs_backups';
const ZSTD_LEVEL      = process.env.ZSTD_LEVEL      ?? '4';
const OUT_SUFFIX      = '.zfs.zst';

// ---- derived ----
const DS_SAFE         = SOURCE_DATASET.replaceAll('/', '_');  // tank_mail
const TARGET_DIR      = join(TARGET_ROOT, DS_SAFE);
const LOCK_SUBDIR     = 'backup-locks';

// ---- logging ----
function time_stamp() {
  const date = new Date();
  const zpad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${zpad(date.getMonth()+1)}-${zpad(date.getDate())} ${zpad(date.getHours())}:${zpad(date.getMinutes())}:${zpad(date.getSeconds())}`;
};

const LOG = {
  info: 'info',
  warn: 'warning',
  error: 'error',
  debug: 'debug'
};

function log(...args) {
  if (args.length === 0) return;

  const timestamp = `[${time_stamp()}]`;
  const known     = new Set(Object.values(LOG));
  let severity    = LOG.info;
  let payload     = args;

  if (typeof args[0] === 'string' && known.has(args[0])) {
    severity = args[0];
    payload = args.slice(1);
  }

  switch (severity) {
    case LOG.warn:  console.warn  (timestamp, ...payload); break;
    case LOG.error: console.error (timestamp, ...payload); break;    
    case LOG.debug: console.debug (timestamp, ...payload); break;
    case LOG.info:
    default:        console.log   (timestamp, ...payload); break;
  }
}

// ---- helpers ----
function execute_sync (cmd, args) {
  const payload = spawnSync(cmd, args, { encoding: 'utf8' });
  if (payload.error) throw payload.error;
  if (payload.status !== 0) {
    const err = new Error(`${cmd} ${args.join(' ')} failed`);
    err.stdout = payload.stdout; err.stderr = payload.stderr;
    throw err;
  }
  return payload.stdout;
};

async function ls_source(dataset) {
  const output  = execute_sync('zfs', ['list', '-H', '-o', 'name', '-t', 'snapshot', '-s', 'creation', '-r', dataset]);
  const payload = [];
  for (const line of output.split('\n')) {
    if (!line.includes('@')) continue;

    const [ds, snap] = line.split('@', 2);
    if (ds !== dataset) continue;
    if (snap?.endsWith(`_${SOURCE_SUFFIX}`)) payload.push(snap);
  }; return payload;
};

async function ls_target(dir) {
  const payload = new Set();
  let directory = [];
  try { directory = await fs.readdir(dir); } catch {}
  for (const file of directory) {
    if (file.endsWith(OUT_SUFFIX)) payload.add(file.slice(0, -OUT_SUFFIX.length));
  }; return payload;
}

async function prune_target(dir, src_tags) {
  const src = new Set(src_tags);
  let directory = [];
  try { directory = await fs.readdir(dir); } catch {}

  for (const file of directory) {
    if (!file.endsWith(OUT_SUFFIX)) continue;

    const tag = file.slice(0, -OUT_SUFFIX.length);
    if (!src.has(tag)) {
      const target = join(dir, file);
      log(`Prune ${target} (no longer on source)`);
      try { await fs.unlink(target); } catch {}
    }
  }
}

// Stream helpers
function log_stdio(stream, prefix, severity = LOG.error) {
  if (!stream) return;
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      if (line) log(severity, `[${prefix}] ${line}`);
      buffer = buffer.slice(index + 1);
    }
  });
  stream.on('end', () => {
    const rem = buffer.trim();
    if (rem) log(severity, `[${prefix}] ${rem}`);
  });
}

async function wait_proc_completion(process, name) {
  return new Promise((resolve, reject) => {
    process.once('error', (err)  => reject  (new Error(`${name} error: ${err.message}`)));
    process.once('close', (code) => resolve (code));
  });
};

async function send_snapshot(dataset, tag, outPath) {
  const temp = `${outPath}.partial.${process.pid}`;
  log(`send ${dataset}@${tag} -> ${basename(outPath)}`);

  const zfs_args  = ['send', `${dataset}@${tag}`];
  const zstd_args = ['--no-progress', '-q', '-T0', `-${ZSTD_LEVEL}`, '-o', temp];

  const zfs_proc  = spawn('zfs',  zfs_args,  { stdio: ['ignore', 'pipe', 'inherit'] });
  const zstd_proc = spawn('zstd', zstd_args, { stdio: ['pipe',   'ignore', 'pipe']  });

  log_stdio(zstd_proc.stderr, 'zstd', 'error');
  zfs_proc.stdout.pipe(zstd_proc.stdin);

  try {
    const [zfs_code, zstd_code] = await Promise.all([
      wait_proc_completion(zfs_proc,  'zfs'),
      wait_proc_completion(zstd_proc, 'zstd'),
    ]);

    if (zfs_code !== 0 || zstd_code !== 0) {
      throw new Error(`pipeline failed zfs=${zfs_code} zstd=${zstd_code}`);
    }

    await fs.rename(temp, outPath);
  } 
  
  finally { try { await fs.unlink(temp); } catch {} };
};

// ---- lock ----
function is_pid_alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code !== 'ESRCH'; }
};

async function determine_lock_location() {
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : process.env.UID || '0';
  const candidates = [];
  if (process.env.LOCK_ROOT) candidates.push(process.env.LOCK_ROOT);
  if (process.env.XDG_RUNTIME_DIR) candidates.push(process.env.XDG_RUNTIME_DIR);
  candidates.push(`/run/user/${uid}`);
  candidates.push('/tmp');

  for (const base of candidates) {
    if (!base) continue;

    try {
      const dir = join(base, LOCK_SUBDIR);
      await fs.mkdir(dir, { recursive: true });

      // Write probe to ensure writability
      const probe = join(dir, `.probe-${process.pid}`);
      await fs.writeFile(probe, 'ok', { flag: 'w' });
      await fs.unlink   (probe).catch(() => {});
      return dir;
    } catch {}
  }
  // Fallback (very unlikely to reach here)
  return '/tmp';
}

async function acquire_lock() {
  await fs.mkdir(TARGET_DIR, { recursive: true });

  const lockRoot  = await determine_lock_location();
  const lockPath  = join(lockRoot, `backup-${DS_SAFE}.lock`);
  const metadata  = { pid: process.pid, startedAt: new Date().toISOString() };
  try { await fs.writeFile(lockPath, JSON.stringify(metadata) + '\n', { flag: 'wx', encoding: 'utf8' }); } 
  
  catch (err) {
    // If lock exists, check if stale
    if (err && (err.code === 'EEXIST' || err.code === 'EACCES')) {
      let pid       = null;
      let startedAt = null;
      try {
        const raw   = await fs.readFile(lockPath, 'utf8');
        const data  = JSON.parse(raw);
        pid         = Number(data?.pid) || null;
        startedAt   = data?.startedAt   || null;
      } catch {}

      if (pid && is_pid_alive(pid)) {
        log(LOG.info, `another run active (pid ${pid}${startedAt ? ', since ' + startedAt : ''}); exiting`);
        process.exit(0);
      }

      // Stale or unreadable lock: try to remove and retry once
      try { await fs.unlink(lockPath); } catch {}
      try { await fs.writeFile(lockPath, JSON.stringify(metadata) + '\n', { flag: 'wx', encoding: 'utf8' }); } 
      catch (e) {
        log(LOG.info, 'another run active; exiting');
        process.exit(0);
      }
    }
    
    else { throw err; }
  };

  const unlock = async () => { try { await fs.unlink(lockPath); } catch {} };
  process.on('SIGINT', unlock);
  process.on('SIGTERM', unlock);
  process.on('exit', async () => { await unlock(); });
}

// ---- main ----
(async () => {
  log(LOG.info, 'Launching zfs image manager.')

  for (const bin of ['zfs', 'zstd']) {
    const r = spawnSync('which', [bin], { stdio: 'ignore' });
    if (r.status !== 0) { log(LOG.error, `Error: '${bin}' not found in PATH`); process.exit(1); }
  }

  await acquire_lock();

  try {
    const source  = await ls_source   (SOURCE_DATASET);
    const backed  = await ls_target   (TARGET_DIR);
    const pruned  = await prune_target(TARGET_DIR, source);

    for (const payload of source) {
      if (backed.has(payload)) continue;

      const target = join(TARGET_DIR, `${payload}${OUT_SUFFIX}`);
      await send_snapshot(SOURCE_DATASET, payload, target);
    }

    const execution_time = (new Date().getTime() - STARTED_AT.getTime()) / 1000;
    log(LOG.info, `Finished in ${execution_time} seconds.`);
  }
  
  catch (e) {
    log(LOG.error, e?.message ?? e);
    process.exitCode = 1;
  };
  
})();

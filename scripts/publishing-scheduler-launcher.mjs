import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { sanitizeSchedulerLogMessage } from './publishing-scheduler-log.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const Database = require('better-sqlite3');
const LOG_BYTES = 2 * 1024 * 1024;
const LOG_FILES = 5;
const ID = crypto.randomUUID();
let lockPath;
let stopPath;
let child;
let stopping = false;
let lockOwned = false;

function argsOf(argv) {
  const result = { databasePath: null, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--database-path') result.databasePath = argv[++i] ?? null;
    else if (arg === '--dry-run') result.dryRun = true;
    else throw new Error('launcher_argument_invalid');
  }
  if (!result.databasePath || !result.dryRun) throw new Error('launcher_requires_database_path_and_explicit_dry_run');
  return result;
}

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }
function rotateLogs(logPath) {
  try { if (fs.statSync(logPath).size < LOG_BYTES) return; } catch { return; }
  for (let i = LOG_FILES - 1; i >= 1; i -= 1) {
    const source = i === 1 ? logPath : `${logPath}.${i - 1}`;
    const destination = `${logPath}.${i}`;
    try { if (fs.existsSync(destination)) fs.unlinkSync(destination); } catch { /* best effort */ }
    try { if (fs.existsSync(source)) fs.renameSync(source, destination); } catch { /* best effort */ }
  }
}

const stateRoot = () => {
  const local = process.env.LOCALAPPDATA;
  if (!local) throw new Error('launcher_localappdata_unavailable');
  return path.join(local, 'OddlyTechnical', 'Harness', 'Scheduler');
};

function log(event, details = {}) {
  const record = JSON.stringify({ at: new Date().toISOString(), event, instanceId: ID, ...details, providerExecution: 'DISABLED' });
  process.stdout.write(`${record}\n`);
  try {
    const file = path.join(stateRoot(), 'scheduler-launcher.jsonl');
    ensureDir(path.dirname(file));
    rotateLogs(file);
    fs.appendFileSync(file, `${record}\n`, { encoding: 'utf8' });
  } catch { /* Console diagnostics remain available if local log storage fails. */ }
}

function processState(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function openDb(dbPath, readonly = true) {
  const db = new Database(dbPath, { readonly, fileMustExist: true, timeout: 5000 });
  db.pragma('busy_timeout=5000');
  return db;
}

function preflight(dbPath) {
  if (!fs.existsSync(dbPath)) throw new Error('launcher_database_file_missing');
  const db = openDb(dbPath, true);
  try {
    if (db.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('launcher_database_integrity_failed');
    if (db.pragma('foreign_key_check').length !== 0) throw new Error('launcher_database_foreign_key_check_failed');
    const state = db.prepare("SELECT mode,scheduler_enabled,public_execution_enabled FROM publishing_scheduler_config WHERE id='local'").get();
    if (!state) throw new Error('launcher_scheduler_schema_unavailable');
    if (state.scheduler_enabled !== 1) throw new Error('launcher_persisted_scheduler_disabled');
    if (state.mode !== 'DRY_RUN') throw new Error('launcher_mode_must_be_dry_run');
    if (state.public_execution_enabled !== 0) throw new Error('launcher_public_execution_must_be_disabled');
    const worker = db.prepare("SELECT worker_id,process_id,lease_expires_at,heartbeat_at FROM publishing_scheduler_worker_state WHERE id='local'").get();
    if (!worker) throw new Error('launcher_worker_schema_unavailable');
    if (process.env.SCHEDULER_MISSED_POLICY && process.env.SCHEDULER_MISSED_POLICY !== 'hold_for_review') throw new Error('launcher_missed_policy_must_hold_for_review');
    const poll = Number(process.env.SCHEDULER_POLL_INTERVAL_SECONDS ?? 30);
    const lease = Number(process.env.SCHEDULER_LEASE_DURATION_SECONDS ?? 90);
    if (!Number.isInteger(poll) || poll < 5 || poll > 300 || !Number.isInteger(lease) || lease < 30 || lease > 600 || lease < poll * 2) throw new Error('launcher_worker_timing_configuration_invalid');
    return { mode: state.mode, schedulerEnabled: state.scheduler_enabled === 1, publicExecution: state.public_execution_enabled === 1 };
  } finally { db.close(); }
}

function assertWorkerLeaseAvailable(dbPath) {
  const db = openDb(dbPath, true);
  try {
    const worker = db.prepare("SELECT worker_id,lease_expires_at FROM publishing_scheduler_worker_state WHERE id='local'").get();
    if (worker?.worker_id && Date.parse(worker.lease_expires_at ?? '') > Date.now()) throw new Error('launcher_worker_lease_already_active');
  } finally { db.close(); }
}

function recordStartupFailure(dbPath, code) {
  try {
    const db = openDb(dbPath, false);
    try {
      const worker = db.prepare("SELECT worker_id,lease_expires_at FROM publishing_scheduler_worker_state WHERE id='local'").get();
      if (!worker?.worker_id || Date.parse(worker.lease_expires_at ?? '') <= Date.now()) {
        db.prepare("UPDATE publishing_scheduler_worker_state SET last_error_code=?,updated_at=? WHERE id='local'").run(code, new Date().toISOString());
      }
    } finally { db.close(); }
  } catch { /* The launcher log is the fallback diagnostic when SQLite cannot be opened. */ }
}

function getPnpm() {
  const where = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'where.exe');
  const found = spawnSync(where, ['pnpm.cmd'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  const candidate = found.status === 0 ? found.stdout.split(/\r?\n/).map(x => x.trim()).find(Boolean) : null;
  if (!candidate || !fs.existsSync(candidate)) throw new Error('launcher_pnpm_executable_not_found');
  return candidate;
}

function acquireLock(dbPath) {
  lockPath = path.join(stateRoot(), `${crypto.createHash('sha256').update(dbPath.toLowerCase()).digest('hex').slice(0, 24)}.lock.json`);
  stopPath = `${lockPath}.stop`;
  ensureDir(path.dirname(lockPath));
  for (let pass = 0; pass < 2; pass += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ instanceId: ID, launcherPid: process.pid, databasePath: dbPath, stopFile: stopPath, startedAt: new Date().toISOString() }));
      fs.closeSync(fd); lockOwned = true; return;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let existing;
      try { existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { throw new Error('launcher_instance_lock_invalid_manual_review_required'); }
      if (processState(existing.launcherPid)) throw new Error('launcher_instance_already_running');
      const db = openDb(dbPath, true);
      let active = false;
      try { const row = db.prepare("SELECT worker_id,lease_expires_at FROM publishing_scheduler_worker_state WHERE id='local'").get(); active = Boolean(row?.worker_id && Date.parse(row.lease_expires_at ?? '') > Date.now()); }
      finally { db.close(); }
      if (active) throw new Error('launcher_stale_lock_but_worker_lease_active');
      const quarantine = `${lockPath}.stale.${ID}`;
      fs.renameSync(lockPath, quarantine);
      try { fs.unlinkSync(quarantine); } catch { /* Unique stale marker is harmless and recoverable. */ }
    }
  }
  throw new Error('launcher_instance_lock_acquisition_failed');
}

function writeStopRequest(reason) {
  if (!child || stopping) return;
  stopping = true;
  try { fs.writeFileSync(stopPath, JSON.stringify({ requestedAt: new Date().toISOString(), reason })); }
  catch (error) { log('graceful_stop_request_failed', { reason: safeMessage(error?.message ?? error) }); }
  log('graceful_stop_requested', { reason });
}

async function run() {
  let dbPath = '';
  try {
    const args = argsOf(process.argv.slice(2));
    dbPath = path.resolve(args.databasePath);
    if (process.platform !== 'win32') throw new Error('launcher_requires_windows');
    if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('launcher_node_24_or_newer_required');
    const policy = preflight(dbPath);
    const pnpm = getPnpm();
    acquireLock(dbPath);
    assertWorkerLeaseAvailable(dbPath);
    try { if (fs.existsSync(stopPath)) fs.unlinkSync(stopPath); } catch { /* Lock ownership guarantees this is our stop marker. */ }
    const env = { ...process.env, HARNESS_DATABASE_PATH: dbPath, SCHEDULER_ENABLED: 'true', SCHEDULER_MISSED_POLICY: 'hold_for_review', SCHEDULER_STOP_FILE: stopPath };
    log('scheduler_launcher_started', { databasePath: dbPath, mode: policy.mode, persistedSchedulerEnabled: policy.schedulerEnabled, publicExecution: 'DISABLED', missedSchedulePolicy: 'hold_for_review' });
    child = spawn(pnpm, ['run', 'operator:publishing:scheduler'], { cwd: root, env, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', chunk => log('worker_stdout', { message: sanitizeSchedulerLogMessage(chunk.toString().trim()) }));
    child.stderr?.on('data', chunk => log('worker_stderr', { message: sanitizeSchedulerLogMessage(chunk.toString().trim()) }));
    child.once('error', error => { log('worker_process_error', { reason: sanitizeSchedulerLogMessage(error.message) }); });
    const childExit = new Promise(resolve => { child.once('exit', (code, signal) => resolve({ code, signal })); });
    process.once('SIGINT', () => writeStopRequest('console_interrupt'));
    process.once('SIGTERM', () => writeStopRequest('termination_signal'));
    const result = await childExit;
    log('scheduler_launcher_stopped', { childExitCode: result.code, childSignal: result.signal, gracefulStop: stopping });
    if (result.code !== 0) recordStartupFailure(dbPath, 'scheduler_launcher_worker_exit_nonzero');
    process.exitCode = result.code ?? 1;
  } catch (error) {
    const reason = sanitizeSchedulerLogMessage(error?.message ?? error);
    log('scheduler_launcher_blocked', { reason });
    if (dbPath) recordStartupFailure(dbPath, `scheduler_launcher_${reason.split(':')[0].replace(/[^a-z0-9_-]/gi, '_').slice(0, 100)}`);
    process.exitCode = 1;
  } finally {
    if (lockOwned) {
      try {
        const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (existing.instanceId === ID) fs.unlinkSync(lockPath);
      } catch { /* Never remove a lock not demonstrably owned by this instance. */ }
      lockOwned = false;
    }
  }
}

process.once('exit', () => {
  if (lockOwned) {
    try { const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')); if (existing.instanceId === ID) fs.unlinkSync(lockPath); } catch { /* Best effort after abrupt termination. */ }
  }
});

run();

/**
 * Incident monitor for the TravioAfrica ops bot.
 *
 * A single transition-based engine watches MULTIPLE signals. Each signal has
 * its own state machine, its own Redis key, and its own rich embed:
 *
 *   HEALTHY --N consecutive failed checks--> INCIDENT
 *   INCIDENT --2 consecutive good checks----> RECOVERED
 *
 *  Signals:
 *   api       local + public health endpoint (N=2, ~60s)
 *   load      1-min load vs cores x 2        (N=4, ~2min — deploy bursts
 *                                            self-resolve before paging;
 *                                            suppressed while package
 *                                            maintenance runs)
 *   disk      /  usage > 85%                 (N=2)
 *   ram       memory usage > 85%             (N=2)
 *   swap      swap usage > 50%               (N=2)
 *   postgres  psql SELECT 1                  (N=2)
 *   redis     redis-cli ping                 (N=2)
 *   backup    newest dump < 26h old          (N=2)
 *   scheduler registered BullMQ sweep not running within 2x cadence (N=2)
 *   ssl       TLS cert expiry > sslDays      (N=2)
 *
 * A signal only fires once per incident (no duplicate cards), and repeated
 * failing polls while an incident is open do NOT re-post. State is persisted
 * per-check in Redis so a bot restart resumes an open incident exactly once.
 *
 * On declare/recover it posts a rich, diagnostic Discord embed to the
 * incidents channel via the shared webhook notifier (notifyDiscord), so
 * delivery never depends on channel visibility / permissions.
 *
 * LIKELY CAUSE is evidence-based ("restart occurred ~Xs after deployment"),
 * and the conclusion is labeled ASSESSMENT — correlation is not proof.
 *
 * @version 3.0.0
 */

const { execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const tls = require('tls');
const { notifyDiscord } = require('../../src/core/services/discordNotifier');

const DEFAULT_INTERVAL_MS = 30 * 1000;
const LOCAL_TIMEOUT_MS = 8000;
const PUBLIC_TIMEOUT_MS = 10000;
const MAX_ERR_TAIL_LINES = 10;
const REDIS_STATE_KEY_PREFIX = 'incident:monitor:state';

// Consecutive-check thresholds. At a 30s interval, FAIL_THRESHOLD=2 declares
// an incident ~60s after the first failure; RECOVER_THRESHOLD=2 resolves ~60s
// after the signal returns. Single transient blips never fire.
const FAIL_THRESHOLD = 2;
const RECOVER_THRESHOLD = 2;
// Load is more volatile (deploys/restarts burst CPU for a minute or two), so
// require ~2min of sustained pressure before declaring. Recovery stays quick.
const LOAD_FAIL_SAMPLES = 4;
// Package maintenance legitimately saturates a two-core box: the snap refresh
// that paged this alert (chromium + mesa) ran for ten minutes and held load
// over 4.0 for ~2½ of them on an otherwise 90%-idle server. Load is therefore
// suppressed while such a job is running — but only for a bounded window,
// because a change stuck for longer than this IS the incident. The window is
// generous on purpose: a normal refresh took 10m on this box.
const MAINTENANCE_GRACE_MS = 30 * 60 * 1000;
// Programs that mean the box is doing package/maintenance work. Matched on the
// executable (and, for interpreter-hosted scripts, the script path) rather than
// on the whole command line: `pm2-logrotate` and the resident
// `unattended-upgrade-shutdown` waiter match a naive substring and are always
// present, which would have suppressed every load alert forever.
const MAINTENANCE_LABELS = {
  unsquashfs: 'snap refresh',
  mksquashfs: 'snap refresh',
  'snap-update-ns': 'snap refresh',
  apparmor_parser: 'snap refresh',
  dpkg: 'package upgrade',
  'dpkg-deb': 'package upgrade',
  'apt-get': 'package upgrade',
  'apt-helper': 'package upgrade',
  'unattended-upgrade': 'package upgrade',
  logrotate: 'logrotate',
  pg_dump: 'database backup',
  pg_restore: 'database backup',
};
const INTERPRETERS = new Set(['python3', 'python', 'perl', 'ruby', 'node', 'sh', 'bash', 'dash']);
// Never counts as maintenance, whatever its command line mentions.
const NOT_MAINTENANCE = /unattended-upgrade-shutdown|pm2-logrotate|snapd\.socket/;
// Memory and swap are just as bursty: `npm install` + `prisma generate` + a
// model reload during a deploy, or an operator's own diagnostic scans
// (`find /`, `lsof`) push a genuinely healthy box over the threshold for a
// sample or two. Two samples opened an incident for a 60s spike and then
// resolved it 60s later — noise that trains people to ignore the channel.
// Same ~2min sustained-pressure bar as load; recovery is still quick.
const RESOURCE_FAIL_SAMPLES = 4;
// sslDays is deliberately BELOW Let's Encrypt's 30-day renewal window so a
// normal renewal (which fires the moment <30 days remain) never trips the
// alert, while a genuinely failed renewal still warns with weeks to spare.
const THRESHOLDS = { rams: '85', disk: '85', swap: '50', backupHours: 26, sslDays: 21 };

function sh(cmd) {
  return execSync(cmd, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 10000 }).trim();
}

async function fetchHealth(url, timeoutMs) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return { ok: res.status === 200, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}

async function fetchHealthJson(url, timeoutMs) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status !== 200) return { ok: false, status: res.status, json: null };
    const json = await res.json().catch(() => null);
    return { ok: true, status: res.status, json };
  } catch {
    return { ok: false, status: 0, json: null };
  }
}

function readTail(file, lines = MAX_ERR_TAIL_LINES) {
  try {
    const out = sh(`tail -n ${lines} '${file}' 2>/dev/null`);
    return out || '';
  } catch {
    return '';
  }
}

function safeJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return [];
  }
}

/**
 * Days until the TLS certificate for `host` expires, measured with a raw
 * handshake. rejectUnauthorized:false so an already-expired or otherwise
 * invalid cert is still readable — we want to measure it, not fail the
 * connection. Resolves null on any connect/timeout error; the `api` signal
 * already owns "host unreachable", so a null here must never raise a second,
 * misleading incident.
 */
function certExpiryDays(host, port = 443, timeoutMs = LOCAL_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    let socket;
    try {
      const opts = { host, port, rejectUnauthorized: false, timeout: timeoutMs };
      // SNI must be a hostname, never a bare IP.
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) opts.servername = host;
      socket = tls.connect(opts, () => {
        try {
          const cert = socket.getPeerCertificate();
          const validTo = cert && cert.valid_to ? new Date(cert.valid_to) : null;
          if (!validTo || Number.isNaN(validTo.getTime())) return done(null);
          done({ days: (validTo.getTime() - Date.now()) / 86400000, validTo: validTo.toISOString() });
        } catch {
          done(null);
        } finally {
          socket.end();
        }
      });
    } catch {
      return done(null);
    }
    socket.on('error', () => done(null));
    socket.on('timeout', () => {
      socket.destroy();
      done(null);
    });
  });
}

function cpuUsagePct() {
  // Two /proc/stat samples ~150ms apart to derive a near-real-time CPU%.
  try {
    const read = () =>
      sh(`awk '/^cpu / {print $2+$3+$4, $5+$6+$7+$8}' /proc/stat`);
    const a = read().split(/\s+/).map(Number);
    // synchronous delay via a short shell sleep
    sh('sleep 0.15');
    const b = read().split(/\s+/).map(Number);
    const busy = b[0] - a[0];
    const total = (b[0] + b[1]) - (a[0] + a[1]);
    return total > 0 ? Math.round((busy / total) * 100) : null;
  } catch {
    return null;
  }
}

function topCpuProcesses() {
  try {
    // `ps -eo pcpu` reports the LIFETIME average, so the sampler reads ~100%
    // (it spent most of its own one-second life on CPU) and every load alert
    // blamed `ps`. top's SECOND batch sample is a real interval reading.
    const out = sh(`LC_ALL=C top -b -n2 -d0.5 -w 200 | awk '/^ *PID /{n++} n==2' | head -12`);
    const SELF = new Set(['ps', 'top', 'sh', 'bash', 'dash', 'awk', 'grep', 'sort', 'head', 'cut', 'sed', 'tr', 'sleep']);
    return String(out || '')
      .split('\n')
      .filter((l) => /^\s*\d+\s/.test(l))
      .map((l) => {
        const f = l.trim().split(/\s+/);
        // PID USER PR NI VIRT RES SHR S %CPU %MEM TIME+ COMMAND…
        return { cpu: Number(f[8]), mem: Number(f[9]), cmd: f.slice(11).join(' ') || '?' };
      })
      // The diagnostic's own helpers are not a cause of anything. Match on the
      // executable (first token) so `ps -eo …` is filtered like plain `ps`.
      .filter((p) => !SELF.has(p.cmd.split(/\s+/)[0].split('/').pop()) && Number.isFinite(p.cpu) && p.cpu > 0)
      .slice(0, 4)
      .map((p) => `${p.cpu.toFixed(1)}% cpu  ${p.mem.toFixed(1)}% mem  ${p.cmd}`);
  } catch {
    return null;
  }
}

// First moment the CURRENT maintenance job was seen, so a stuck job can be
// told apart from a normal refresh that finishes on its own.
let maintenanceSince = 0;
let maintenanceLabel = null;

function basenameOf(path) {
  return String(path || '').split('/').pop();
}

/**
 * Label a single `ps -eo args` line, or null when it is not maintenance.
 * @returns {string|null}
 */
function maintenanceLabelFor(line) {
  if (NOT_MAINTENANCE.test(line)) return null;
  const tokens = String(line || '').trim().split(/\s+/);
  if (!tokens[0]) return null;
  const candidates = [basenameOf(tokens[0])];
  // A shebang script runs as `/usr/bin/python3 /usr/bin/unattended-upgrade …`,
  // so the program the operator recognises is the second token.
  if (INTERPRETERS.has(candidates[0]) && tokens[1]) candidates.push(basenameOf(tokens[1]));
  for (const c of candidates) if (MAINTENANCE_LABELS[c]) return MAINTENANCE_LABELS[c];
  return null;
}

/**
 * Is a package/maintenance job running right now?
 *
 * @returns {{label: string, stuck: boolean}|null} null when nothing is running.
 */
function detectMaintenance() {
  const found = new Set();

  // snapd knows about its own changes; "Doing" also covers the quiet gaps
  // between unsquashfs and the AppArmor rebuild.
  try {
    const out = sh(`snap changes 2>/dev/null | grep -E '^[0-9]+ +(Doing|Undoing) ' || true`);
    if (out) found.add('snap change');
  } catch {
    // snap absent — the process scan below still works
  }

  try {
    const ps = sh(`ps -eo args --no-headers`);
    for (const line of String(ps || '').split('\n')) {
      const label = maintenanceLabelFor(line);
      if (label) found.add(label);
    }
  } catch {
    // best effort
  }

  if (found.size === 0) {
    maintenanceSince = 0;
    maintenanceLabel = null;
    return null;
  }

  const label = [...found].join(', ');
  if (!maintenanceSince || label !== maintenanceLabel) {
    maintenanceSince = Date.now();
    maintenanceLabel = label;
  }
  return { label, stuck: Date.now() - maintenanceSince > MAINTENANCE_GRACE_MS };
}

/**
 * Collect server-side diagnostics to determine the exact cause.
 * Every check is best-effort; failures become null/''.
 */
async function collectDiagnostics(ctx) {
  const diag = {};

  try {
    const procs = safeJson(sh('pm2 jlist'));
    diag.pm2 = procs.map((p) => ({
      name: p.name,
      status: p.pm2_env?.status || 'unknown',
      // `restart_time` is PM2's LIFETIME restart counter: it only ever grows,
      // so "restarted 265×" is usually just "this process has existed a while".
      // Kept for context, never as incident evidence.
      restarts: p.pm2_env?.restart_time ?? 0,
      // `unstable_restarts` is the real crash-loop signal: consecutive restarts
      // that never reached PM2's stable-uptime bar. 0 while `restarts` is high
      // means the process is healthy and merely old.
      unstableRestarts: p.pm2_env?.unstable_restarts ?? 0,
      uptimeSec: p.pm2_env?.status === 'online' ? Math.round((Date.now() - (p.pm2_env?.pm_uptime || Date.now())) / 1000) : null,
      memMB: Math.round((p.monit?.memory || 0) / 1024 / 1024),
      pid: p.pid,
    }));
  } catch {
    diag.pm2 = null;
  }

  try {
    // Count PM2 God daemons. More than one means a stray daemon (usually one
    // started as root) is competing for port 5000 — the exact cause of the
    // EADDRINUSE restart-loop incidents the monitor used to only see as
    // "HIGH LOAD".
    const out = sh(`ps -eo pid,user,args | grep -F 'God Daemon' | grep -v grep || true`);
    diag.pm2daemons = String(out)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.includes('God Daemon'))
      .map((l) => {
        const user = l.split(/\s+/)[1] || '?';
        const home = (l.match(/\(([^)]+)\)/) || [])[1] || '?';
        return { user, home };
      });
  } catch {
    diag.pm2daemons = null;
  }

  try {
    if (ctx.sslHost) {
      const info = await certExpiryDays(ctx.sslHost);
      diag.ssl = info
        ? { host: ctx.sslHost, days: Math.floor(info.days), validTo: info.validTo }
        : { host: ctx.sslHost, days: null };
    }
  } catch {
    diag.ssl = null;
  }

  try {
    const api = diag.pm2?.find((p) => p.name === 'expedition-api');
    const commitTime = sh(`cd ${ctx.repoDir} && git log -1 --format=%ci 2>/dev/null`);
    const apiUpSinceSec = api?.uptimeSec ?? null;
    diag.deploy = {
      lastCommitAt: commitTime || null,
      apiUpSinceSec,
      restartedRecently: apiUpSinceSec !== null && apiUpSinceSec < 600, // restarted <10m ago
    };
  } catch {
    diag.deploy = null;
  }

  diag.errorTail = readTail(ctx.errorLog);

  try {
    const out = sh(`psql "${ctx.databaseUrl}" -tAc 'SELECT 1' 2>/dev/null`);
    diag.database = out.trim() === '1' ? 'ok' : 'down';
  } catch {
    diag.database = 'down';
  }

  try {
    // Parse password from the redis:// URL and use -a (redis-cli -u with an
    // empty username is rejected by Redis 6+ ACL as WRONGPASS).
    const m = String(ctx.redisUrl || '').match(/redis:\/\/:([^@]+)@/);
    const pw = m ? m[1] : '';
    const out = sh(`redis-cli -h 127.0.0.1 -p 6379 -a '${pw}' --no-auth-warning ping 2>/dev/null`);
    diag.redis = out.includes('PONG') ? 'ok' : 'down';
  } catch {
    diag.redis = 'down';
  }

  try {
    diag.nginx = sh('systemctl is-active nginx 2>/dev/null') === 'active' ? 'ok' : 'down';
  } catch {
    diag.nginx = 'unknown';
  }

  try {
    const df = sh(`df -P / | tail -1`);
    const parts = df.split(/\s+/);
    diag.disk = { usedPct: parts[4] || null, total: parts[1] ? `${Math.round(parts[1] / 1024)}G` : null };
  } catch {
    diag.disk = null;
  }
  try {
    diag.memory = sh(`free -m | awk 'NR==2{printf "%.0f%% used (%d/%d MB)", ($2-$7)/$2*100, $3, $2}'`);
  } catch {
    diag.memory = null;
  }
  try {
    diag.load = sh(`cat /proc/loadavg | cut -d' ' -f1-3`);
  } catch {
    diag.load = null;
  }
  diag.cpu = cpuUsagePct();
  diag.topCpu = topCpuProcesses();

  return diag;
}

function fmtTimestamp(ms) {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

/**
 * Deterministic "what the monitor actually observed" lines, derived from diag.
 */
function checkFirstLines(diag) {
  const lines = [];
  const api = diag?.pm2?.find((p) => p.name === 'expedition-api');
  if (api) {
    // Evidence, not the lifetime counter: a crash loop shows up as
    // `unstableRestarts`, a deploy as a short uptime. `restarts` alone says
    // nothing — a process that has run for months has restarted hundreds of
    // times and is perfectly healthy.
    const loop = api.unstableRestarts || 0;
    if (api.status !== 'online') lines.push(`❌ expedition-api: \`${api.status}\``);
    else if (loop > 0) lines.push(`🚨 expedition-api: online but crash-looping (${loop} unstable restart${loop === 1 ? '' : 's'})`);
    else if (api.uptimeSec != null && api.uptimeSec < 600) lines.push(`⚠️ expedition-api: online, restarted ~${api.uptimeSec}s ago`);
    else lines.push(`✅ expedition-api: online`);
  } else {
    lines.push(`❓ expedition-api: no PM2 process found`);
  }
  lines.push(diag?.database === 'ok' ? `✅ PostgreSQL: reachable` : `❌ PostgreSQL: unreachable`);
  lines.push(diag?.redis === 'ok' ? `✅ Redis: reachable` : `❌ Redis: unreachable`);
  lines.push(diag?.nginx === 'ok' ? `✅ Nginx: active` : `❌ Nginx: not active`);
  if (diag?.ssl) {
    lines.push(
      diag.ssl.days == null
        ? `❓ SSL: cert expiry unknown (${diag.ssl.host})`
        : `${diag.ssl.days > THRESHOLDS.sslDays ? '✅' : '⚠️'} SSL: ${diag.ssl.host} cert expires in ${diag.ssl.days}d`,
    );
  }
  if (diag?.deploy?.restartedRecently) {
    lines.push(`⚠️ API restarted ~${diag.deploy.apiUpSinceSec}s ago`);
  }
  return lines;
}

function depsLine(diag) {
  const sym = (s) => (s === 'ok' ? '✅' : s === 'down' ? '❌' : '❓');
  return `${sym(diag?.database)} PostgreSQL   ${sym(diag?.redis)} Redis   ${sym(diag?.nginx)} Nginx`;
}

function resourcesLine(diag) {
  const parts = [];
  if (diag?.cpu != null) parts.push(`CPU ${diag.cpu}%`);
  if (diag?.memory) parts.push(diag.memory);
  if (diag?.disk?.usedPct) parts.push(`Disk ${diag.disk.usedPct}`);
  if (diag?.load) parts.push(`Load ${diag.load}`);
  return parts.length ? parts.join(' · ') : '—';
}

// ── Signal definitions ──────────────────────────────────────────────────
// Each check owns one Redis key so an open card resumes after a bot restart
// without duplicating. `probe` returns { healthy, detail } or throws → treated
// as unhealthy (a check we cannot measure is worth knowing about).
const SIGNALS = [
  { id: 'api', label: 'API', fail: FAIL_THRESHOLD, titleDown: '🚨 PRODUCTION INCIDENT', titleUp: '✅ INCIDENT RESOLVED' },
  { id: 'load', label: 'LOAD', fail: LOAD_FAIL_SAMPLES, titleDown: '🚨 HIGH LOAD', titleUp: '✅ LOAD NORMAL' },
  { id: 'disk', label: 'DISK', fail: FAIL_THRESHOLD, titleDown: '🚨 DISK SPACE', titleUp: '✅ DISK OK' },
  { id: 'ram', label: 'MEMORY', fail: RESOURCE_FAIL_SAMPLES, titleDown: '🚨 MEMORY PRESSURE', titleUp: '✅ MEMORY OK' },
  { id: 'swap', label: 'SWAP', fail: RESOURCE_FAIL_SAMPLES, titleDown: '🚨 SWAP PRESSURE', titleUp: '✅ SWAP OK' },
  { id: 'postgres', label: 'POSTGRES', fail: FAIL_THRESHOLD, titleDown: '🚨 POSTGRES DOWN', titleUp: '✅ POSTGRES OK' },
  { id: 'redis', label: 'REDIS', fail: FAIL_THRESHOLD, titleDown: '🚨 REDIS DOWN', titleUp: '✅ REDIS OK' },
  { id: 'backup', label: 'BACKUP', fail: FAIL_THRESHOLD, titleDown: '🚨 BACKUP STALE', titleUp: '✅ BACKUP OK' },
  { id: 'scheduler', label: 'SCHEDULER', fail: FAIL_THRESHOLD, titleDown: '🚨 SCHEDULER STALLED', titleUp: '✅ SCHEDULER OK' },
  { id: 'ssl', label: 'SSL', fail: FAIL_THRESHOLD, titleDown: '🚨 SSL CERT EXPIRING', titleUp: '✅ SSL CERT OK' },
  { id: 'apperrors', label: 'APP ERRORS', fail: FAIL_THRESHOLD, titleDown: '🚨 ERROR RATE SPIKE', titleUp: '✅ ERROR RATE NORMAL' },
];

function stateKey(id) {
  return `${REDIS_STATE_KEY_PREFIX}:${id}`;
}

/**
 * Probe each signal once. Best-effort: a probe that cannot run reports
 * unhealthy=false detail via catch → treats unmeasurable as healthy (no false
 * alarms) while collectDiagnostics still captures why diagnostics failed.
 */
async function probeSignal(id, env) {
  switch (id) {
    case 'api': {
      const local = await fetchHealth(env.apiUrl, LOCAL_TIMEOUT_MS);
      const pub = env.publicUrl ? await fetchHealth(env.publicUrl, PUBLIC_TIMEOUT_MS) : local;
      return { healthy: local.ok && pub.ok, detail: `local ${local.status} · public ${pub.ok ? pub.status : 'down'}` };
    }
    case 'load': {
      const cores = os.cpus().length || 2;
      const limit = cores * 2;
      const raw = fs.readFileSync('/proc/loadavg', 'utf8');
      const parts = raw.trim().split(/\s+/);
      const load1 = parseFloat(parts[0]);
      if (!(load1 > limit)) {
        return { healthy: true, detail: `load1 ${load1.toFixed(2)} ≤ ${limit} (${cores} cores)` };
      }

      // High load with a package job running is the box doing what it was
      // asked to do, not an incident — unless that job is stuck.
      const maintenance = detectMaintenance();
      if (maintenance && !maintenance.stuck) {
        return {
          healthy: true,
          suppressed: true,
          detail: `load1 ${load1.toFixed(2)} > ${limit} (${cores} cores) — ${maintenance.label} in progress`,
        };
      }
      if (maintenance?.stuck) {
        const mins = Math.round((Date.now() - maintenanceSince) / 60000);
        return {
          healthy: false,
          detail: `load1 ${load1.toFixed(2)} > ${limit} (${cores} cores) — ${maintenance.label} still running after ${mins}m`,
        };
      }
      return { healthy: false, detail: `load1 ${load1.toFixed(2)} > ${limit} (${cores} cores)` };
    }
    case 'disk': {
      const out = sh(`df -P / | tail -1`);
      const pct = parseInt(String(out).split(/\s+/)[4], 10);
      return { healthy: !(pct > THRESHOLDS.disk), detail: `root ${pct}% used` };
    }
    case 'ram': {
      const mem = fs.readFileSync('/proc/meminfo', 'utf8');
      const total = Number((mem.match(/MemTotal:\s+(\d+)/) || [])[1] || 0);
      const avail = Number((mem.match(/MemAvailable:\s+(\d+)/) || [])[1] || 0);
      const used = total > 0 ? Math.round(((total - avail) / total) * 100) : 0;
      return { healthy: !(used > THRESHOLDS.rams), detail: `memory ${used}% used (${Math.round(total / 1024)}MB)` };
    }
    case 'swap': {
      const mem = fs.readFileSync('/proc/meminfo', 'utf8');
      const total = Number((mem.match(/SwapTotal:\s+(\d+)/) || [])[1] || 0);
      const free = Number((mem.match(/SwapFree:\s+(\d+)/) || [])[1] || 0);
      const used = total > 0 ? Math.round(((total - free) / total) * 100) : 0;
      return { healthy: !(used > THRESHOLDS.swap), detail: `swap ${used}% used` };
    }
    case 'postgres': {
      const out = sh(`psql "${env.databaseUrl}" -tAc 'SELECT 1' 2>/dev/null`);
      return { healthy: out.trim() === '1', detail: 'PostgreSQL unreachable' };
    }
    case 'redis': {
      const m = String(env.redisUrl || '').match(/redis:\/\/:([^@]+)@/);
      const pw = m ? m[1] : '';
      const out = sh(`redis-cli -h 127.0.0.1 -p 6379 -a '${pw}' --no-auth-warning ping 2>/dev/null`);
      return { healthy: out.includes('PONG'), detail: 'Redis unreachable' };
    }
    case 'backup': {
      const dir = env.backupDir;
      if (!dir) return { healthy: true, detail: 'backupDir not configured' };
      if (!fs.existsSync(dir)) return { healthy: false, detail: `backup dir missing (${dir})` };
      const files = fs
        .readdirSync(dir)
        .filter((f) => f.startsWith('travio-') && f.endsWith('.dump'))
        .sort()
        .reverse();
      if (!files.length) return { healthy: false, detail: 'no backup file found' };
      const st = fs.statSync(`${dir}/${files[0]}`);
      const ageH = (Date.now() - st.mtimeMs) / 3600000;
      return { healthy: ageH <= THRESHOLDS.backupHours, detail: `newest ${files[0]} is ${ageH.toFixed(1)}h old` };
    }
    case 'scheduler': {
      // Parse the scheduler health block exposed on the app's /health. A job
      // scheduler that is REGISTERED but silently NOT executing is the real
      // risk — stale[] captures that (last run > 2x cadence).
      const r = await fetchHealthJson(env.apiUrl, LOCAL_TIMEOUT_MS);
      if (!r.ok) return { healthy: true, detail: 'api /health unreachable (covered by api signal)' };
      const s = r.json?.scheduler;
      // No scheduler block / redis down / unknown → not a scheduler problem.
      if (!s || s.status === 'unknown') return { healthy: true, detail: 'scheduler status unknown (redis?)' };
      const stale = s.stale || [];
      const missing = s.missing || [];
      if (s.status === 'healthy' && stale.length === 0 && missing.length === 0) {
        return { healthy: true, detail: `${s.registered ?? '?'}/${s.expected ?? '?'} registered` };
      }
      const bits = [];
      if (missing.length) bits.push(`missing: ${missing.join(', ')}`);
      for (const st of stale) {
        bits.push(`${st.jobName} stale ${st.consecutiveFailures ? `(${st.consecutiveFailures} failures)` : '(no recent run)'}`);
      }
      return { healthy: false, detail: `${s.status} — ${bits.join('; ') || 'no detail'}` };
    }
    case 'pm2daemons': {
      const out = sh(`ps -eo pid,user,args | grep -F 'God Daemon' | grep -v grep || true`);
      const rows = String(out)
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.includes('God Daemon'));
      const homes = rows.map((l) => (l.match(/\(([^)]+)\)/) || [])[1]).filter(Boolean);
      return {
        healthy: rows.length <= 1,
        detail: rows.length <= 1
          ? `1 daemon (${homes[0] || 'unknown'})`
          : `${rows.length} daemons (${homes.join(', ')}) — duplicate fights for port 5000`,
      };
    }
    case 'ssl': {
      const host = env.sslHost;
      if (!host) return { healthy: true, detail: 'sslHost not configured' };
      const info = await certExpiryDays(host);
      if (!info) {
        return { healthy: true, detail: `cert expiry unknown for ${host} (host unreachable — covered by api signal)` };
      }
      const days = Math.floor(info.days);
      const limit = Number(env.sslAlertDays || THRESHOLDS.sslDays);
      return {
        healthy: days > limit,
        detail: `cert for ${host} expires in ${days}d (${info.validTo.slice(0, 10)}) — alert threshold ${limit}d`,
      };
    }
    case 'apperrors': {
      // Query the SystemError dedup table for the number of DISTINCT error types
      // that fired recently vs. the prior day's baseline. A relative spike (≥4×
      // baseline) or an absolute storm (≥30) means something just broke — a
      // deploy or an external dependency — not a slow infra leak the resource
      // signals already cover.
      const sql =
        'SELECT ' +
        "count(*) FILTER (WHERE \"lastSeenAt\" >= now() - interval '15 minutes')::int AS recent, " +
        "count(*) FILTER (WHERE \"lastSeenAt\" >= now() - interval '24 hours' AND \"lastSeenAt\" < now() - interval '15 minutes')::int AS prior " +
        'FROM "SystemError";';
      const escaped = sql.replace(/"/g, '\\"');
      try {
        const out = sh(`psql "${env.databaseUrl}" -tAc "${escaped}" 2>/dev/null`);
        const parts = String(out).trim().split('|').map((s) => parseInt(s, 10));
        const recent = Number.isFinite(parts[0]) ? parts[0] : 0;
        const prior = Number.isFinite(parts[1]) ? parts[1] : 0;
        const baseline15 = prior / 95; // ~15-min bucket over the prior 23.75h
        const spike = recent >= 6 && recent >= 4 * Math.max(baseline15, 0.5);
        const storm = recent >= 30;
        return {
          healthy: !(spike || storm),
          detail: `${recent} distinct error${recent === 1 ? '' : 's'} in 15m (prior day ~${baseline15.toFixed(1)}/15m)`,
        };
      } catch {
        // psql failed → the postgres signal owns "database unreachable"; this
        // signal is a rate check and must stay quiet when it cannot measure.
        return { healthy: true, detail: 'SystemError count unavailable (psql failed)' };
      }
    }
    default:
      return { healthy: true, detail: 'unknown signal' };
  }
}

// ── Embed building ──────────────────────────────────────────────────────
function commonDiagFields(diag, { includeError = true } = {}) {
  const fields = [
    { name: 'DEPENDENCIES', value: depsLine(diag), inline: false },
    { name: 'RESOURCES', value: resourcesLine(diag) || '—', inline: false },
  ];
  if (includeError && diag?.errorTail) {
    fields.push({ name: 'LATEST ERROR', value: `\`\`\`\n${diag.errorTail.slice(0, 900)}\n\`\`\``, inline: false });
  }
  return fields;
}

function buildCauseAndAssessment(signal, detail, diag) {
  const api = diag?.pm2?.find((p) => p.name === 'expedition-api');
  // `restarts` is PM2's lifetime counter and is NOT evidence of anything —
  // a process that has run for months restarts hundreds of times and is
  // healthy. The signals that mean something are:
  //   unstableRestarts  consecutive restarts that never stabilised (crash loop)
  //   uptimeSec < 600   a restart just happened (deploy or otherwise)
  const loop = api?.unstableRestarts || 0;
  const restartedRecently =
    Boolean(diag?.deploy?.restartedRecently) ||
    (api?.uptimeSec != null && api.uptimeSec < 600);
  const top = diag?.topCpu?.slice(0, 3).join('\n');
  let cause;
  let assessment;

  if (signal === 'api') {
    const likelyCauseLines = [];
    if (loop > 0) {
      likelyCauseLines.push(`PM2 crash loop — \`expedition-api\` has ${loop} unstable restart${loop === 1 ? '' : 's'}`);
    } else if (restartedRecently) {
      likelyCauseLines.push(`\`expedition-api\` restarted ~${api?.uptimeSec ?? diag?.deploy?.apiUpSinceSec}s ago`);
    } else if (api && api.status !== 'online') {
      likelyCauseLines.push(`\`expedition-api\` is not online (\`${api.status}\`)`);
    } else {
      likelyCauseLines.push('Health check failed (no recent PM2 restart detected)');
    }
    cause = likelyCauseLines.join('\n');
    assessment = 'Unclassified — correlation has not established a cause.';
    if (diag?.deploy?.restartedRecently) {
      assessment = `Likely deploy-related transient — API restart occurred ~${diag.deploy.apiUpSinceSec}s after deployment (${diag.deploy.lastCommitAt || 'recent commit'}).`;
    }
    return { cause, assessment };
  }

  if (signal === 'scheduler') {
    cause = `A scheduled BullMQ sweep is not executing on time.\nObservation: ${detail}`;
    if (restartedRecently) {
      cause += `\nNote: \`expedition-api\` restarted ~${api?.uptimeSec ?? diag?.deploy?.apiUpSinceSec}s ago — workers/schedulers re-register on boot, so this may have self-healed.`;
    }
    assessment = diag?.deploy?.restartedRecently
      ? 'Scheduler stall detected right after a deployment/restart — confirm schedulers re-verified (registerSchedules/verifySchedules) and the missed run was caught up.'
      : 'A scheduler exists in Redis but has not executed within 2× its cadence. Check the BullMQ worker is consuming (queue logs) and the handler is not throwing/retry-looping.';
    return { cause, assessment };
  }

  if (signal === 'pm2daemons') {
    const daemons = diag?.pm2daemons || [];
    cause = `More than one PM2 daemon is running.\nObservation: ${detail}`;
    if (daemons.length) {
      cause += `\nDaemons:\n${daemons.map((d) => `  ${d.user} → ${d.home}`).join('\n')}`;
    }
    assessment =
      'A second PM2 daemon (usually one started as root) binds port 5000, so the deploy-owned expedition-api crash-loops on EADDRINUSE. Fix: PM2_HOME=/root/.pm2 pm2 delete all && PM2_HOME=/root/.pm2 pm2 kill, then reload as deploy. Never run pm2 as root.';
    return { cause, assessment };
  }

  if (signal === 'ssl') {
    cause = `The TLS certificate is approaching expiry.\nObservation: ${detail}`;
    assessment =
      "Let's Encrypt renews automatically ~30 days before expiry (certbot cron + nginx reload post-hook). A cert this close to expiry means renewal is failing — check `certbot renew --dry-run`, that the deploy post-hook reloads nginx, and that ports 80/443 are reachable for the ACME challenge.";
    return { cause, assessment };
  }

  if (signal === 'apperrors') {
    cause = `Application error rate spiked.\nObservation: ${detail}`;
    if (restartedRecently) {
      cause += `\nNote: \`expedition-api\` restarted ~${api?.uptimeSec ?? diag?.deploy?.apiUpSinceSec}s ago — a deploy or restart often precedes an error spike.`;
    }
    assessment =
      'A burst of distinct application errors (SystemError rows) in the last 15 minutes. Open the error observability view (admin → system errors) for the top error domains, and correlate with the most recent deploy or an external dependency (Stripe/PayPal) failure.';
    return { cause, assessment };
  }

  // Resource signals: same evidence discipline — crash loop or a restart that
  // just happened, plus the top CPU consumers that explain the spike. The
  // lifetime restart counter is never a cause.
  if (loop > 0) {
    cause = `PM2 crash loop — \`expedition-api\` has ${loop} unstable restart${loop === 1 ? '' : 's'} (${api?.status || '?'})`;
    if (restartedRecently) {
      cause += `, most recently ~${api?.uptimeSec ?? diag?.deploy?.apiUpSinceSec}s ago`;
    }
    cause += `\nObservation: ${detail}`;
    if (top) cause += `\nTop CPU:\n${top}`;
    assessment = 'The API is restarting without reaching a stable uptime. Look for a bind failure (EADDRINUSE from a stray PM2 daemon), an uncaught exception on boot, or a memory limit kill — and check the PM2 error log.';
  } else if (restartedRecently) {
    cause = `Processes restarted ~${api?.uptimeSec ?? diag?.deploy?.apiUpSinceSec}s ago`;
    cause += `\nObservation: ${detail}`;
    if (top) cause += `\nTop CPU:\n${top}`;
    assessment = `Likely deploy-related transient — CPU/memory burst while the API recompiled and PM2 restarted (commit ${diag.deploy?.lastCommitAt || 'recent'}).`;
  } else {
    cause = `Observation: ${detail}`;
    if (top) cause += `\nTop CPU:\n${top}`;
    if (diag?.deploy?.restartedRecently) {
      assessment = 'A deployment restarted processes recently; this may be a transient burst rather than a sustained issue.';
    } else {
      assessment =
        'Unclassified — no recent restart or deployment detected. Compare the top CPU consumers with the CPU total: high load with idle CPUs means blocked I/O (D-state) rather than a busy process.';
    }
  }
  return { cause, assessment };
}

/**
 * Build a Discord embed payload for a signal transition.
 *
 * @param {Object} o
 * @param {string} o.direction - 'down' (incident) or 'up' (recovered).
 * @param {string} [o.signal]  - signal id (default 'api').
 * @param {string} [o.detail]  - observed detail (e.g. load reading).
 * @param {Object} [o.diag]    - diagnostics from collectDiagnostics().
 */
function buildEmbed({ direction, startedAt, resolvedAt, durationSec, signal = 'api', detail = '', diag }) {
  const meta = SIGNALS.find((s) => s.id === signal) || SIGNALS[0];
  const incident = direction === 'down';

  if (incident) {
    const { cause, assessment } = buildCauseAndAssessment(signal, detail, diag);
    const fields = [
      { name: 'LIKELY CAUSE', value: cause, inline: false },
      { name: 'ASSESSMENT', value: assessment, inline: false },
      ...commonDiagFields(diag),
    ];
    if (diag?.deploy?.lastCommitAt) {
      fields.push({ name: 'Commit', value: diag.deploy.lastCommitAt, inline: false });
    }
    if (signal === 'api') {
      fields.push({ name: 'CHECK FIRST', value: checkFirstLines(diag).join('\n'), inline: false });
    }
    const headline = signal === 'api' ? 'API: DOWN' : `${meta.label}: PROBLEM`;
    return {
      title: meta.titleDown,
      color: 0xff4444,
      content: `**${headline}** · ${detail || 'check failed'} · Detected ${fmtTimestamp(startedAt)} · Duration: ongoing`,
      fields,
    };
  }

  const fields = [
    ...commonDiagFields(diag, { includeError: false }),
    { name: 'CHECK FIRST', value: checkFirstLines(diag).join('\n'), inline: false },
  ];
  const headline = signal === 'api' ? 'API: UP' : `${meta.label}: OK`;
  return {
    title: meta.titleUp,
    color: 0x00c853,
    content: `**${headline}** · Downtime: ${Math.round(durationSec)}s · Recovered ${fmtTimestamp(resolvedAt)}`,
    fields,
  };
}

/**
 * Start the incident monitor.
 *
 * @param {Object} opts
 * @param {string} opts.target   - Human-readable monitor target (log only).
 * @param {Object} opts.env      - { apiUrl, publicUrl, databaseUrl, redisUrl,
 *                                 repoDir, errorLog, backupDir, intervalMs }.
 * @param {Object} [opts.redis]  - Redis client with get/set for state persistence.
 * @param {Object} [opts.logger] - { log, warn } (defaults to console).
 * @returns {{ stop: Function, tick: Function, ready: Promise }}
 */
function startIncidentMonitor({ target, env, redis, logger }) {
  if (!env?.apiUrl) {
    (logger?.warn || console.warn)('[incident] monitor not started (missing apiUrl)');
    return;
  }

  const intervalMs = env.intervalMs || DEFAULT_INTERVAL_MS;
  const log = (m) => (logger?.log || console.log)(`[incident] ${m}`);
  const warn = (m) => (logger?.warn || console.warn)(`[incident] ${m}`);

  // Per-signal runtime state.
  const checks = new Map(
    SIGNALS.map((s) => [
      s.id,
      { meta: s, state: 'HEALTHY', downSince: 0, failStreak: 0, passStreak: 0 },
    ])
  );

  let active = false;
  let timer = null;
  let startupResolve = null;
  const ready = new Promise((resolve) => {
    startupResolve = resolve;
  });

  async function persist(id, c) {
    try {
      if (redis) {
        await redis.set(
          stateKey(id),
          JSON.stringify({ state: c.state, downSince: c.downSince, failStreak: c.failStreak, passStreak: c.passStreak }),
          'EX',
          3600
        );
      }
    } catch {
      // non-fatal
    }
  }

  async function loadPersisted(id, c) {
    try {
      const raw = redis ? await redis.get(stateKey(id)) : null;
      if (!raw) return;
      const p = JSON.parse(raw);
      if (p && p.state === 'INCIDENT') {
        c.state = 'INCIDENT';
        c.downSince = p.downSince || Date.now();
        c.passStreak = p.passStreak || 0;
      }
    } catch {
      // fresh state is fine
    }
  }

  async function post(signalId, payload, direction) {
    const opts = {
      title: payload.title,
      color: payload.color,
      fields: payload.fields,
      timestamp: new Date().toISOString(),
    };
    if (direction === 'down') {
      // Escalation: ping the on-call role so a fresh incident can't scroll by.
      if (env.oncallRoleId) {
        payload.content = `<@&${env.oncallRoleId}> ${payload.content}`;
        opts.allowedMentions = { parse: ['roles'] };
      }
      // Acknowledgement: an interactive button so someone can claim ownership.
      opts.components = [
        {
          type: 1,
          components: [
            { type: 2, style: 1, label: 'Acknowledge', custom_id: `inc:ack:${signalId}` },
          ],
        },
      ];
    }
    await notifyDiscord('incidents', payload.content, opts);
  }

  async function checkSignal(id) {
    const c = checks.get(id);
    if (!c) return;
    try {
      const result = await probeSignal(id, env);
      const healthy = result.healthy;
      const detail = result.detail || '';
      const now = Date.now();

      // A suppressed reading is explicitly expected (package maintenance).
      // Note it once per streak so the journal explains a quiet channel.
      if (result.suppressed && !c.suppressLogged) {
        c.suppressLogged = true;
        log(`${id} suppressed: ${detail}`);
      } else if (!result.suppressed) {
        c.suppressLogged = false;
      }

      if (!healthy && c.state === 'HEALTHY') {
        c.failStreak += 1;
        c.passStreak = 0;
        await persist(id, c);
        if (c.failStreak >= c.meta.fail) {
          c.state = 'INCIDENT';
          c.downSince = now;
          c.failStreak = 0;
          await persist(id, c);
          const diag = await collectDiagnostics(env);
          const payload = buildEmbed({ direction: 'down', startedAt: now, signal: id, detail, diag });
          log(`INCIDENT ${id} at ${target} (${c.meta.fail} consecutive failures): ${detail}`);
          await post(id, payload, 'down');
        }
      } else if (healthy && c.state === 'INCIDENT') {
        c.passStreak += 1;
        await persist(id, c);
        if (c.passStreak >= RECOVER_THRESHOLD) {
          const durationSec = Math.round((now - c.downSince) / 1000);
          c.state = 'HEALTHY';
          c.passStreak = 0;
          await persist(id, c);
          const diag = await collectDiagnostics(env);
          const payload = buildEmbed({ direction: 'up', startedAt: c.downSince, resolvedAt: now, durationSec, signal: id, detail, diag });
          log(`RECOVERED ${id} after ${durationSec}s at ${target}`);
          await post(id, payload, 'up');
        }
      } else if (healthy && c.state === 'HEALTHY') {
        // steady state — reset transient streak noise
        c.failStreak = 0;
      }
      // state === 'INCIDENT' && !healthy: no re-post, keep waiting for recovery
    } catch (e) {
      // A probe that throws (e.g. transient shell error) must not crash the
      // whole engine or spam Discord. Log and continue.
      warn(`probe ${id} error: ${e.message}`);
    }
  }

  async function tick() {
    if (active) return;
    active = true;
    try {
      for (const id of checks.keys()) {
        await checkSignal(id);
      }
    } finally {
      active = false;
    }
  }

  (async () => {
    for (const [id, c] of checks) {
      await loadPersisted(id, c);
    }
    await tick();
    if (startupResolve) startupResolve();
    timer = setInterval(tick, intervalMs);
    timer.unref?.();
  })();

  return { stop: () => clearInterval(timer), tick, ready };
}

module.exports = {
  startIncidentMonitor,
  collectDiagnostics,
  buildEmbed,
  fetchHealth,
  probeSignal,
  certExpiryDays,
  SIGNALS,
  FAIL_THRESHOLD,
  RECOVER_THRESHOLD,
  LOAD_FAIL_SAMPLES,
  RESOURCE_FAIL_SAMPLES,
  detectMaintenance,
  topCpuProcesses,
  MAINTENANCE_GRACE_MS,
};

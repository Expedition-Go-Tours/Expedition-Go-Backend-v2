jest.mock('child_process', () => ({
  execSync: jest.fn(() => {
    throw new Error('simulated shell unavailable');
  }),
}));

jest.mock('../../src/core/services/discordNotifier', () => ({
  notifyDiscord: jest.fn(() => Promise.resolve()),
}));

const { notifyDiscord } = require('../../src/core/services/discordNotifier');
const {
  buildEmbed,
  collectDiagnostics,
  fetchHealth,
  probeSignal,
  startIncidentMonitor,
  FAIL_THRESHOLD,
  RECOVER_THRESHOLD,
  LOAD_FAIL_SAMPLES,
  RESOURCE_FAIL_SAMPLES,
  SIGNALS,
} = require('../../bots/discord-bot/incidentMonitor');

const BASE = {
  target: 'apiv1.travioafrica.com/health',
  startedAt: 1700000000000,
  resolvedAt: 1700000030000,
  durationSec: 30,
};

describe('thresholds', () => {
  it('declares after 2 consecutive failures and recovers after 2 good checks', () => {
    expect(FAIL_THRESHOLD).toBe(2);
    expect(RECOVER_THRESHOLD).toBe(2);
  });

  it('gives bursty resource checks the same sustained-pressure bar as load', () => {
    // A deploy (`npm install` + `prisma generate` + model reload) and an
    // operator's own `find`/`lsof` scans push memory over the threshold for a
    // sample or two. At FAIL_THRESHOLD=2 that opened an incident for a 60s
    // spike and closed it 60s later — noise. Memory/swap now need the same
    // ~2min of sustained pressure load already needed.
    expect(RESOURCE_FAIL_SAMPLES).toBe(LOAD_FAIL_SAMPLES);
    expect(RESOURCE_FAIL_SAMPLES).toBeGreaterThan(FAIL_THRESHOLD);

    const failById = Object.fromEntries(SIGNALS.map((s) => [s.id, s.fail]));
    expect(failById.ram).toBe(RESOURCE_FAIL_SAMPLES);
    expect(failById.swap).toBe(RESOURCE_FAIL_SAMPLES);
    // The checks that are NOT bursty keep the fast 2-sample declaration: an
    // API outage must not wait 2 minutes to page anyone, and disk creeps.
    expect(failById.api).toBe(FAIL_THRESHOLD);
    expect(failById.disk).toBe(FAIL_THRESHOLD);
    expect(failById.postgres).toBe(FAIL_THRESHOLD);
  });
});

describe('buildEmbed', () => {
  const diag = {
    pm2: [
      // `restarts` is PM2's LIFETIME counter — 6 here means "has existed a
      // while", not "restarted 6 times in this incident". `unstableRestarts`
      // is the crash-loop signal and `uptimeSec: 8` is what says a restart
      // just happened.
      { name: 'expedition-api', status: 'online', restarts: 6, unstableRestarts: 0, uptimeSec: 8, memMB: 300, pid: 1 },
      { name: 'discord-bot', status: 'online', restarts: 0, unstableRestarts: 0, uptimeSec: 900, memMB: 90, pid: 2 },
    ],
    deploy: { lastCommitAt: '2026-09-01 13:20:00', apiUpSinceSec: 8, restartedRecently: true },
    errorTail: 'TypeError: something failed\n    at line 1',
    database: 'ok',
    redis: 'ok',
    nginx: 'ok',
    disk: { total: '75G', usedPct: '21%' },
    memory: '62% used',
    load: '0.19 0.88 0.66',
    cpu: 31,
  };

  it('builds a red incident embed with evidence-based LIKELY CAUSE + ASSESSMENT', () => {
    const e = buildEmbed({ direction: 'down', ...BASE, diag });
    expect(e.title).toBe('🚨 PRODUCTION INCIDENT');
    expect(e.color).toBe(0xff4444);
    expect(e.content).toContain('API: DOWN');
    expect(e.content).toContain('Duration: ongoing');

    const byName = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
    // Evidence, not overstatement: the cause names the restart that just
    // happened (uptime), never the lifetime restart counter.
    expect(byName['LIKELY CAUSE']).toContain('restarted ~8s ago');
    expect(byName['LIKELY CAUSE']).not.toContain('6×');
    expect(byName['ASSESSMENT']).toContain('Likely deploy-related transient');
    expect(byName['ASSESSMENT']).toContain('~8s after deployment');
    expect(byName['DEPENDENCIES']).toContain('✅ PostgreSQL');
    expect(byName['RESOURCES']).toContain('CPU 31%');
    expect(byName['LATEST ERROR']).toContain('TypeError');
    expect(byName['CHECK FIRST']).toContain('⚠️ expedition-api: online, restarted ~8s ago');
    expect(byName['Commit']).toContain('13:20:00');
  });

  it('labels unclassified assessment when no deploy correlation', () => {
    const d = { ...diag, deploy: null, pm2: [{ name: 'expedition-api', status: 'online', restarts: 0, unstableRestarts: 0, uptimeSec: 900, memMB: 300 }] };
    const e = buildEmbed({ direction: 'down', ...BASE, diag: d });
    const byName = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
    expect(byName['ASSESSMENT']).toContain('Unclassified');
    expect(byName['LIKELY CAUSE']).toContain('no recent PM2 restart detected');
  });

  it('builds a green resolved embed with downtime duration', () => {
    const e = buildEmbed({ direction: 'up', ...BASE, diag });
    expect(e.title).toBe('✅ INCIDENT RESOLVED');
    expect(e.color).toBe(0x00c853);
    expect(e.content).toContain('API: UP');
    expect(e.content).toContain('Downtime: 30s');
    const byName = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
    expect(byName['DEPENDENCIES']).toContain('✅ PostgreSQL');
  });

  it('handles missing diagnostics gracefully', () => {
    const e = buildEmbed({ direction: 'down', ...BASE, diag: null });
    expect(e.title).toBe('🚨 PRODUCTION INCIDENT');
    const byName = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
    expect(byName['LIKELY CAUSE']).toContain('Health check failed');
    expect(byName['ASSESSMENT']).toContain('Unclassified');
  });

  it('never contains raw secrets / provider keys in the embed', () => {
    const e = buildEmbed({ direction: 'down', ...BASE, diag });
    const blob = JSON.stringify(e);
    expect(blob).not.toMatch(/sk_test|postgres:|DATABASE_URL|Bearer |password|MIMO_API_KEY/i);
  });
});

describe('fetchHealth', () => {
  it('returns ok when status is 200', async () => {
    global.fetch = async () => ({ status: 200 });
    const r = await fetchHealth('http://x/health', 1000);
    expect(r.ok).toBe(true);
  });

  it('returns down on non-200', async () => {
    global.fetch = async () => ({ status: 503 });
    const r = await fetchHealth('http://x/health', 1000);
    expect(r.ok).toBe(false);
  });

  it('returns down when fetch throws', async () => {
    global.fetch = async () => { throw new Error('timeout'); };
    const r = await fetchHealth('http://x/health', 1000);
    expect(r.ok).toBe(false);
  });
});

describe('collectDiagnostics', () => {
  const ctx = {
    repoDir: '/repo',
    errorLog: '/logs/api-error.log',
    databaseUrl: 'postgresql://u:p@localhost/db',
    redisUrl: 'redis://:pw@localhost:6379',
  };

  it('returns all diagnostic keys without throwing when shell is unavailable', async () => {
    const diag = await collectDiagnostics(ctx);
    for (const k of ['pm2', 'deploy', 'errorTail', 'database', 'redis', 'nginx', 'disk', 'memory', 'load', 'cpu', 'topCpu']) {
      expect(k in diag).toBe(true);
    }
  });
});

describe('startIncidentMonitor', () => {
  const makeRedis = () => ({
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
  });

  const makeEnv = (over = {}) => ({
    apiUrl: 'http://127.0.0.1:5000/health',
    publicUrl: 'https://apiv1.travioafrica.com/health',
    databaseUrl: 'postgresql://u:p@localhost/db',
    redisUrl: 'redis://:pw@localhost:6379',
    repoDir: '/repo',
    errorLog: '/logs/api-error.log',
    intervalMs: 100000, // keep the poll loop from firing during tests
    ...over,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    notifyDiscord.mockResolvedValue(undefined);
  });

  it('declares one incident after FAIL_THRESHOLD failures, then recovers after RECOVER_THRESHOLD good checks', async () => {
    let healthy = true;
    global.fetch = jest.fn(async () => ({ status: healthy ? 200 : 503 }));

    const redis = makeRedis();
    const { stop, tick, ready } = startIncidentMonitor({ target: 'x', env: makeEnv(), redis });

    await ready; // startup check ran on healthy baseline
    expect(notifyDiscord).not.toHaveBeenCalled();

    // 1st failure → streak 1, no alert yet
    healthy = false;
    await tick();
    expect(notifyDiscord).not.toHaveBeenCalled();

    // 2nd failure → declare incident
    await tick();
    expect(notifyDiscord).toHaveBeenCalledTimes(1);
    const [chan1, , opts1] = notifyDiscord.mock.calls[0];
    expect(chan1).toBe('incidents');
    expect(opts1.title).toBe('🚨 PRODUCTION INCIDENT');
    expect(opts1.color).toBe(0xff4444);

    // still down: no re-post
    await tick();
    await tick();
    await tick();
    expect(notifyDiscord).toHaveBeenCalledTimes(1);

    // recovery: 1st good check → no alert yet
    healthy = true;
    await tick();
    expect(notifyDiscord).toHaveBeenCalledTimes(1);

    // 2nd good check → resolved
    await tick();
    expect(notifyDiscord).toHaveBeenCalledTimes(2);
    const [, , opts2] = notifyDiscord.mock.calls[1];
    expect(opts2.title).toBe('✅ INCIDENT RESOLVED');
    expect(opts2.color).toBe(0x00c853);

    stop();
  });

  it('does not fire on a single transient failure followed by recovery', async () => {
    let healthy = true;
    global.fetch = jest.fn(async () => ({ status: healthy ? 200 : 503 }));
    const redis = makeRedis();
    const { stop, tick, ready } = startIncidentMonitor({ target: 'x', env: makeEnv(), redis });
    await ready;

    healthy = false;
    await tick(); // 1 failure
    healthy = true;
    await tick(); // back to healthy
    await tick();
    expect(notifyDiscord).not.toHaveBeenCalled();

    stop();
  });

  it('resumes an open incident from Redis without a duplicate card', async () => {
    let healthy = false;
    global.fetch = jest.fn(async () => ({ status: healthy ? 200 : 503 }));
    const redis = makeRedis();
    // Only the api signal has an open incident persisted; other signals are healthy.
    redis.get.mockImplementation((key) =>
      key.endsWith(':api')
        ? Promise.resolve(JSON.stringify({ state: 'INCIDENT', downSince: Date.now() - 60000, passStreak: 0 }))
        : Promise.resolve(null)
    );

    const { stop, tick, ready } = startIncidentMonitor({ target: 'x', env: makeEnv(), redis });
    await ready; // startup check ran while still down → no new incident
    expect(notifyDiscord).not.toHaveBeenCalled();

    // recovery after 2 good checks
    healthy = true;
    await tick();
    await tick();
    expect(notifyDiscord).toHaveBeenCalledTimes(1);
    const [, , opts] = notifyDiscord.mock.calls[0];
    expect(opts.title).toBe('✅ INCIDENT RESOLVED');

    stop();
  });

  it('does not start when apiUrl is missing', () => {
    expect(startIncidentMonitor({ target: 'x', env: {} })).toBeUndefined();
  });

  it('mentions the on-call role and attaches an Acknowledge button on declare', async () => {
    let healthy = true;
    global.fetch = jest.fn(async () => ({ status: healthy ? 200 : 503 }));
    const redis = makeRedis();
    const { stop, tick, ready } = startIncidentMonitor({
      target: 'x',
      env: makeEnv({ oncallRoleId: '1234567890' }),
      redis,
    });
    await ready;

    healthy = false;
    await tick();
    await tick(); // declare

    const [chan, content, opts] = notifyDiscord.mock.calls[0];
    expect(chan).toBe('incidents');
    expect(content).toContain('<@&1234567890>');
    expect(opts.allowedMentions).toEqual({ parse: ['roles'] });
    expect(opts.components).toEqual([
      {
        type: 1,
        components: [
          { type: 2, style: 1, label: 'Acknowledge', custom_id: 'inc:ack:api' },
        ],
      },
    ]);

    stop();
  });

  it('does not mention a role when none is configured', async () => {
    let healthy = true;
    global.fetch = jest.fn(async () => ({ status: healthy ? 200 : 503 }));
    const redis = makeRedis();
    const { stop, tick, ready } = startIncidentMonitor({ target: 'x', env: makeEnv(), redis });
    await ready;
    healthy = false;
    await tick();
    await tick();
    const [, content, opts] = notifyDiscord.mock.calls[0];
    expect(content).not.toContain('<@&');
    expect(opts.allowedMentions).toBeUndefined();
    stop();
  });
});

describe('SIGNALS (multi-check parity)', () => {
  it('exports per-signal threshold constants', () => {
    expect(FAIL_THRESHOLD).toBe(2);
    expect(RECOVER_THRESHOLD).toBe(2);
    expect(LOAD_FAIL_SAMPLES).toBe(4); // load must be sustained ~2min before paging
  });

  it('has all resource signals with their own Redis state keys', async () => {
    const { SIGNALS } = require('../../bots/discord-bot/incidentMonitor');
    const ids = SIGNALS.map((s) => s.id);
    expect(ids).toEqual(
      expect.arrayContaining(['api', 'load', 'disk', 'ram', 'swap', 'postgres', 'redis', 'backup'])
    );
    // Each signal must map to a distinct Redis key (no shared state between signals).
    const keys = ids.map((id) => `incident:monitor:state:${id}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('probeSignal', () => {
  it('reports api health from the local+public fetch', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({ status: 200 })
      .mockResolvedValueOnce({ status: 503 });
    const r = await probeSignal('api', { apiUrl: 'http://x', publicUrl: 'http://y' });
    expect(r.healthy).toBe(false);
  });

  it('backup flags a missing or stale backup as unhealthy', async () => {
    // Missing dir → unhealthy (no backup file found)
    const r = await probeSignal('backup', { backupDir: '/definitely/not/here' });
    expect(r.healthy).toBe(false);
  });

  it('scheduler reports healthy when all registered sweeps are running', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      status: 200,
      json: async () => ({ scheduler: { status: 'healthy', expected: 20, registered: 20, missing: [], stale: [] } }),
    });
    const r = await probeSignal('scheduler', { apiUrl: 'http://x' });
    expect(r.healthy).toBe(true);
    expect(r.detail).toContain('20/20');
  });

  it('scheduler pages when a registered sweep is stale/missing', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      status: 200,
      json: async () => ({ scheduler: { status: 'degraded', expected: 20, registered: 20, missing: [], stale: [{ jobName: 'cleanup-stale-bookings', consecutiveFailures: 5 }] } }),
    });
    const r = await probeSignal('scheduler', { apiUrl: 'http://x' });
    expect(r.healthy).toBe(false);
    expect(r.detail).toContain('cleanup-stale-bookings');
  });

  it('scheduler treats unknown (redis down / no block) as non-pageable', async () => {
    // redis down → scheduler status unknown: the api + redis signals cover it
    global.fetch = jest.fn().mockResolvedValue({
      status: 200,
      json: async () => ({ scheduler: { status: 'unknown', expected: 20, registered: 0, missing: [], stale: [] } }),
    });
    const u = await probeSignal('scheduler', { apiUrl: 'http://x' });
    expect(u.healthy).toBe(true);
    // /health not reachable → api signal covers it; scheduler stays quiet
    global.fetch = jest.fn().mockResolvedValue({ status: 503 });
    const n = await probeSignal('scheduler', { apiUrl: 'http://x' });
    expect(n.healthy).toBe(true);
  });

  it('apperrors stays quiet when psql is unavailable (db covered by postgres signal)', async () => {
    // execSync is mocked to throw in this suite, so the psql query can't run.
    // The signal must report healthy (unmeasurable → no false alarm).
    const r = await probeSignal('apperrors', { databaseUrl: 'postgresql://u:p@localhost/db' });
    expect(r.healthy).toBe(true);
    expect(r.detail).toContain('unavailable');
  });
});

describe('resource embeds (parity with API cards)', () => {
  const diag = {
    pm2: [
      { name: 'expedition-api', status: 'online', restarts: 6, unstableRestarts: 0, uptimeSec: 8, memMB: 300, pid: 1 },
      { name: 'discord-bot', status: 'online', restarts: 0, unstableRestarts: 0, uptimeSec: 900, memMB: 90, pid: 2 },
    ],
    deploy: { lastCommitAt: '2026-09-01 13:20:00', apiUpSinceSec: 8, restartedRecently: true },
    errorTail: 'TypeError: something failed\n    at line 1',
    database: 'ok',
    redis: 'ok',
    nginx: 'ok',
    disk: { total: '75G', usedPct: '21%' },
    memory: '62% used',
    load: '4.58 2.10 0.66',
    cpu: 97,
    topCpu: ['97.5  6.0  node', '3.1  1.0  postgres', '2.0  4.3  netdata'],
  };

  it('builds a red HIGH LOAD embed whose LIKELY CAUSE explains the deploy burst', () => {
    const e = buildEmbed({ direction: 'down', signal: 'load', detail: 'load1 4.58 > 4 (2 cores)', startedAt: 1700000000000, diag });
    expect(e.title).toBe('🚨 HIGH LOAD');
    expect(e.color).toBe(0xff4444);
    expect(e.content).toContain('LOAD: PROBLEM');
    const byName = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
    // The cause cites the restart that just happened — not a lifetime counter.
    expect(byName['LIKELY CAUSE']).toContain('Processes restarted ~8s ago');
    expect(byName['LIKELY CAUSE']).not.toContain('burst');
    expect(byName['LIKELY CAUSE']).not.toContain('6×');
    expect(byName['LIKELY CAUSE']).toContain('load1 4.58 > 4');
    expect(byName['LIKELY CAUSE']).toContain('node');
    expect(byName['ASSESSMENT']).toContain('deploy-related transient');
    expect(byName['RESOURCES']).toContain('CPU 97%');
    expect(byName['Commit']).toContain('13:20:00');
  });

  it("never reads PM2's lifetime restart counter as a restart burst", () => {
    // The exact bug behind two real incidents: `restart_time` is cumulative, so
    // a healthy process that has simply existed for weeks reported
    // "PM2 restart burst — restarted 265×" as the cause of unrelated memory
    // and swap alerts.
    const d = {
      ...diag,
      deploy: null,
      pm2: [{ name: 'expedition-api', status: 'online', restarts: 265, unstableRestarts: 0, uptimeSec: 3600, memMB: 340 }],
      topCpu: null,
    };
    for (const signal of ['ram', 'swap', 'load']) {
      const e = buildEmbed({ direction: 'down', signal, detail: 'memory 86% used (3809MB)', startedAt: 1700000000000, diag: d });
      const byName = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
      expect(byName['LIKELY CAUSE']).not.toContain('265');
      expect(byName['LIKELY CAUSE']).not.toContain('burst');
      expect(byName['LIKELY CAUSE']).not.toContain('restarted');
      expect(byName['LIKELY CAUSE']).toContain('memory 86% used');
      expect(byName['ASSESSMENT']).toContain('Unclassified');
    }
    // CHECK FIRST renders on the API card: a process that has simply existed
    // for weeks reads as healthy there, not as "online but restarted 265×".
    const apiCard = buildEmbed({ direction: 'down', signal: 'api', detail: 'local down', startedAt: 1700000000000, diag: d });
    const apiFields = Object.fromEntries(apiCard.fields.map((f) => [f.name, f.value]));
    expect(apiFields['CHECK FIRST']).toContain('✅ expedition-api: online');
  });

  it('calls out a genuine crash loop via unstable restarts', () => {
    const d = {
      ...diag,
      deploy: null,
      pm2: [{ name: 'expedition-api', status: 'online', restarts: 265, unstableRestarts: 4, uptimeSec: 3, memMB: 340 }],
      topCpu: null,
    };
    const e = buildEmbed({ direction: 'down', signal: 'ram', detail: 'memory 86% used', startedAt: 1700000000000, diag: d });
    const byName = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
    expect(byName['LIKELY CAUSE']).toContain('crash loop');
    expect(byName['LIKELY CAUSE']).toContain('4 unstable restarts');
    expect(byName['ASSESSMENT']).toContain('restarting without reaching a stable uptime');

    const apiCard = buildEmbed({ direction: 'down', signal: 'api', detail: 'local down', startedAt: 1700000000000, diag: d });
    const apiFields = Object.fromEntries(apiCard.fields.map((f) => [f.name, f.value]));
    expect(apiFields['CHECK FIRST']).toContain('crash-looping');
  });

  it('resource card without deploy/restart evidence is labeled unclassified', () => {
    const d = { ...diag, deploy: null, pm2: [{ name: 'expedition-api', status: 'online', restarts: 0, uptimeSec: 900, memMB: 300 }], topCpu: null };
    const e = buildEmbed({ direction: 'down', signal: 'disk', detail: 'root 91% used', startedAt: 1700000000000, diag: d });
    expect(e.title).toBe('🚨 DISK SPACE');
    const byName = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
    expect(byName['LIKELY CAUSE']).toContain('root 91% used');
    expect(byName['ASSESSMENT']).toContain('Unclassified');
  });

  it('resource recovery embed is green and carries the signal label', () => {
    const e = buildEmbed({ direction: 'up', signal: 'load', resolvedAt: 1700000030000, durationSec: 30, diag });
    expect(e.title).toBe('✅ LOAD NORMAL');
    expect(e.color).toBe(0x00c853);
    expect(e.content).toContain('LOAD: OK');
  });

  it('scheduler incident embed explains the stalled sweep', () => {
    // No recent restart/deploy: the classic "registered but silent" stall.
    const quietDiag = {
      ...diag,
      deploy: null,
      pm2: [{ name: 'expedition-api', status: 'online', restarts: 0, uptimeSec: 900, memMB: 300 }],
    };
    const e = buildEmbed({ direction: 'down', signal: 'scheduler', detail: 'degraded — cleanup-stale-bookings stale (5 failures)', startedAt: 1700000000000, diag: quietDiag });
    expect(e.title).toBe('🚨 SCHEDULER STALLED');
    expect(e.color).toBe(0xff4444);
    const byName = Object.fromEntries(e.fields.map((f) => [f.name, f.value]));
    expect(byName['LIKELY CAUSE']).toContain('cleanup-stale-bookings');
    expect(byName['ASSESSMENT']).toContain('BullMQ');
  });

  it('scheduler recovery embed resolves to green', () => {
    const e = buildEmbed({ direction: 'up', signal: 'scheduler', resolvedAt: 1700000030000, durationSec: 60, diag });
    expect(e.title).toBe('✅ SCHEDULER OK');
    expect(e.content).toContain('SCHEDULER: OK');
  });

  it('resource embeds never leak secrets', () => {
    const e = buildEmbed({ direction: 'down', signal: 'load', detail: 'x', startedAt: 1700000000000, diag });
    expect(JSON.stringify(e)).not.toMatch(/sk_test|postgres:|DATABASE_URL|Bearer |password|MIMO_API_KEY/i);
  });
});

describe('per-signal state machines', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    notifyDiscord.mockResolvedValue(undefined);
  });

  it('keeps load and api incidents independent (no cross-signal re-post)', async () => {
    let apiHealthy = true;
    global.fetch = jest.fn(async () => ({ status: apiHealthy ? 200 : 503 }));

    const redis = makeRedisKeyed();
    const { stop, tick, ready } = startIncidentMonitor({
      target: 'x',
      env: makeMonitorEnv(),
      redis,
    });
    await ready;
    expect(notifyDiscord).not.toHaveBeenCalled();

    // Only API goes down; other signals stay healthy (their probes throw in
    // this sandbox, so they neither fire nor interfere).
    apiHealthy = false;
    for (let i = 0; i < 5; i++) await tick(); // api needs only 2, but load needs 4+ never fires here
    expect(notifyDiscord).toHaveBeenCalledTimes(1);

    apiHealthy = true;
    for (let i = 0; i < 3; i++) await tick();
    expect(notifyDiscord).toHaveBeenCalledTimes(2); // one api card: down + resolved

    stop();
  });
});

// Helpers used only in this describe block (isolated to avoid ordering issues).
function makeRedisKeyed() {
  return {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
  };
}
function makeMonitorEnv() {
  return {
    apiUrl: 'http://127.0.0.1:5000/health',
    publicUrl: 'https://apiv1.travioafrica.com/health',
    databaseUrl: 'postgresql://u:p@localhost/db',
    redisUrl: 'redis://:pw@localhost:6379',
    repoDir: '/repo',
    errorLog: '/logs/api-error.log',
    intervalMs: 100000,
  };
}




describe('load signal ignores package maintenance', () => {
  const fsReal = jest.requireActual('fs');
  const osReal = jest.requireActual('os');
  const { execSync } = require('child_process');
  const { detectMaintenance, topCpuProcesses, MAINTENANCE_GRACE_MS } = require('../../bots/discord-bot/incidentMonitor');

  const cores = osReal.cpus().length || 2;

  function stubLoad(load1) {
    jest.spyOn(fsReal, 'readFileSync').mockImplementation((p, ...rest) =>
      p === '/proc/loadavg'
        ? `${load1} ${load1} ${load1} 2/541 691032\n`
        : fsReal.readFileSync(p, ...rest));
  }

  // The monitor's own `ps`/`grep` must never be reported as the culprit, and
  // `snap changes` is consulted before the process scan.
  function stubShell({ snapDoing = false, procs = '' } = {}) {
    execSync.mockImplementation((cmd) => {
      if (cmd.includes('snap changes')) {
        return snapDoing ? '7  Doing  today at 21:30 UTC  -  Auto-refresh snaps "mesa-2404"' : '';
      }
      if (cmd.includes('ps -eo args')) return procs;
      return '';
    });
  }

  afterEach(() => {
    jest.restoreAllMocks();
    execSync.mockReset();
    execSync.mockImplementation(() => { throw new Error('simulated shell unavailable'); });
  });

  it('still reports sustained load when nothing is being maintained', async () => {
    stubLoad(cores * 2 + 2);
    stubShell();
    const r = await probeSignal('load', {});
    expect(r.healthy).toBe(false);
    expect(r.detail).toMatch(/load1 .* > /);
    expect(r.suppressed).toBeUndefined();
  });

  it('suppresses load while a snap change is unpacking', async () => {
    stubLoad(cores * 2 + 1.5);
    stubShell({ snapDoing: true });
    const r = await probeSignal('load', {});
    expect(r.healthy).toBe(true);
    expect(r.suppressed).toBe(true);
    expect(r.detail).toContain('snap change');
  });

  it('suppresses load while dpkg/unsquashfs are running', async () => {
    stubLoad(cores * 2 + 2);
    stubShell({ procs: '/usr/bin/unsquashfs -d /snap/mesa-2404 /var/lib/snapd/snaps/mesa.snap\n/usr/bin/dpkg --configure -a' });
    const r = await probeSignal('load', {});
    expect(r.healthy).toBe(true);
    expect(r.suppressed).toBe(true);
  });

  it('ignores resident daemons whose command lines mention maintenance', async () => {
    // Both of these run forever on the box. A substring match on the command
    // line treated them as maintenance in progress, which would have delayed
    // every real load alert by the full grace window.
    stubLoad(cores * 2 + 2);
    stubShell({
      procs: [
        '/usr/bin/python3 /usr/share/unattended-upgrades/unattended-upgrade-shutdown --wait-for-signal',
        'node /home/deploy/.pm2/modules/pm2-logrotate/node_modules/pm2-logrotate/app.js',
        '/usr/lib/snapd/snapd',
        'postgres: checkpointer',
      ].join('\n'),
    });
    const r = await probeSignal('load', {});
    expect(r.healthy).toBe(false);
    expect(r.suppressed).toBeUndefined();
  });

  it('recognises a python-hosted unattended-upgrade run', async () => {
    stubLoad(cores * 2 + 2);
    stubShell({ procs: '/usr/bin/python3 /usr/bin/unattended-upgrade --download-only' });
    const r = await probeSignal('load', {});
    expect(r.suppressed).toBe(true);
    expect(r.detail).toContain('package upgrade');
  });

  it('stops suppressing when the same maintenance job is stuck past the grace window', async () => {
    const start = Date.parse('2026-12-08T21:30:00Z');
    stubLoad(cores * 2 + 3);
    stubShell({ snapDoing: true });

    let now = start;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);

    const first = await probeSignal('load', {});
    expect(first.suppressed).toBe(true);

    const stuckMins = Math.round(MAINTENANCE_GRACE_MS / 60000) + 1;
    now = start + stuckMins * 60 * 1000;
    const later = await probeSignal('load', {});
    expect(later.healthy).toBe(false);
    expect(later.detail).toContain(`still running after ${stuckMins}m`);

    expect(detectMaintenance().stuck).toBe(true);
    spy.mockRestore();
  });

  it('reports real interval CPU and drops the sampler itself', () => {
    const header = '    PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND';
    const rows = [
      ' 691072 root      20   0   10836   4476   3760 R  98.0   0.1   0:00.00 ps -eo args',
      ' 3405195 netdata   20   0  907052 200088  14660 S  42.5   5.1 200:26.03 netdata',
      '  12345 deploy    20   0 1200000 338564   9000 S  12.0   8.6  10:00.00 node bots/discord-bot/index.js',
    ].join('\n');
    stubShell({ procs: '' });
    execSync.mockImplementation(() => `${header}\n${header}\n${rows}`);

    const top = topCpuProcesses();
    expect(top.join('\n')).not.toMatch(/\bps\b/);
    expect(top[0]).toContain('42.5% cpu');
    expect(top[0]).toContain('netdata');
    expect(top[1]).toContain('node');
  });
});

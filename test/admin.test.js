'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createApp } = require('../server');
const { readArtifact } = require('../admin');

const beta = 'test-beta-credential';
const admin = 'test-admin-credential';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bodealer-admin-'));
  const servers = [];
  const jobsDir = path.join(root, 'jobs');
  const solver = path.join(root, 'walrus');
  await fs.writeFile(solver, `#!${process.execPath}
const fs = require('node:fs');
const target = process.argv[process.argv.indexOf('-logresult') + 1];
console.log('admin credential present=' + ('ADMIN_BACKEND_API_TOKEN' in process.env));
fs.writeFileSync(target, 'live result');
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  t.after(async () => {
    for (const { app, server } of servers) {
      await app.locals.shutdown();
      await new Promise((resolve) => server.close(resolve));
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  async function job(state, artifacts = {}) {
    const id = randomUUID();
    const dir = path.join(jobsDir, id);
    await fs.mkdir(dir, { recursive: true });
    if (state !== undefined) await fs.writeFile(path.join(dir, 'state.json'), typeof state === 'string' ? state : JSON.stringify(state));
    for (const [name, data] of Object.entries(artifacts)) await fs.writeFile(path.join(dir, name), data);
    return id;
  }

  async function serve({ adminToken = admin, betaToken = beta } = {}) {
    let clears = 0;
    const app = createApp({
      platform: 'darwin',
      env: { ADMIN_BACKEND_API_TOKEN: adminToken, BACKEND_API_TOKEN: betaToken, WALRUS_PATH: solver, JOBS_DIR: jobsDir, MAX_CONCURRENT_TASKS: '1' },
      resourceMonitor: { setTimer: () => 1, clearTimer: () => { clears++; } },
    });
    await app.locals.ready;
    const server = await new Promise((resolve, reject) => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
      instance.once('error', reject);
    });
    servers.push({ app, server });
    async function request(route, token = admin, options = {}) {
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
        ...options, headers, signal: AbortSignal.timeout(4000),
      });
      const text = await response.text();
      assert.ok(!text.includes(beta) && !text.includes(admin));
      return { status: response.status, headers: response.headers, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text };
    }
    async function submit(config, encoding) {
      const body = new FormData();
      body.append('configFile', new Blob([config]), 'config.txt');
      if (encoding) body.append('encoding', encoding);
      const result = await request('/tasks', beta, { method: 'POST', body });
      assert.equal(result.status, 202);
      return result.body.id;
    }
    async function waitFor(route, predicate) {
      for (let i = 0; i < 100; i++) {
        const result = await request(route);
        if (predicate(result.body)) return result.body;
        await sleep(20);
      }
      assert.fail(`Timed out waiting for ${route}`);
    }
    return { app, request, submit, waitFor, clears: () => clears };
  }

  return { root, jobsDir, job, serve };
}

test('admin and beta authorization boundaries preserve public health and disable unconfigured admin access', async (t) => {
  const f = await fixture(t);
  const { request, app, clears } = await f.serve();
  for (const token of [null, 'wrong-token', beta]) {
    for (const route of ['/admin/overview', `/admin/jobs/${randomUUID()}`, '/ADMIN/unknown']) {
      const result = await request(route, token);
      assert.equal(result.status, 401);
      assert.deepEqual(result.body, { error: 'Unauthorized' });
      assert.equal(result.headers.get('cache-control'), 'private, no-store');
    }
  }
  assert.equal((await request('/tasks')).status, 401);
  assert.equal((await request('/tasks', beta)).status, 200);
  for (const token of [null, admin, beta]) assert.equal((await request('/health', token)).status, 200);
  const result = await request('/admin/overview');
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(result.body.jobCounts, { running: 0, queued: 0, completed: 0, failed: 0, cancelled: 0, total: 0 });
  assert.deepEqual(result.body.recentJobs, []);
  assert.equal((await request('/admin/overview', admin, { method: 'POST' })).status, 404);
  assert.equal((await request(`/admin/jobs/${randomUUID()}`, admin, { method: 'DELETE' })).status, 404);
  await app.locals.shutdown();
  assert.equal(clears(), 1);
  assert.equal((await request('/admin/overview')).body.server.status, 'stopping');
  const disabled = await f.serve({ adminToken: '' });
  assert.equal((await disabled.request('/admin/overview')).status, 401);
  assert.equal((await disabled.request('/tasks', beta)).status, 200);
  const development = await f.serve({ betaToken: '' });
  assert.equal((await development.request('/tasks')).status, 401);
  assert.equal((await development.request('/tasks', null)).status, 200);
  assert.throws(() => createApp({ env: { BACKEND_API_TOKEN: beta, ADMIN_BACKEND_API_TOKEN: beta } }), /tokens must be different/);
  assert.throws(() => createApp({ env: { ADMIN_BACKEND_API_TOKEN: 'invalid token' } }), /without whitespace/);
});

test('overview sorts recovered jobs, limits recent history to 50 and performs no filesystem reads', async (t) => {
  const f = await fixture(t);
  const beginning = Date.UTC(2025, 0, 1);
  const iso = (offset) => new Date(beginning + offset).toISOString();
  await Promise.all(Array.from({ length: 51 }, (_, i) => f.job({
    status: 'completed', createdAt: iso(i * 1000), startedAt: iso(i * 1000 + 250), finishedAt: iso(i * 1000 + 500),
  })));
  const restart = await f.job({ status: 'running', createdAt: iso(60000), startedAt: iso(60200), walrusPath: '/internal/walrus' });
  const cancelled = await f.job({ status: 'cancelled', createdAt: iso(61000), finishedAt: iso(62000) });
  const unknownDates = await f.job({ status: 'cancelled', createdAt: '0' });
  const { request } = await f.serve();
  const read = t.mock.method(fs, 'readFile', () => assert.fail('overview read a file'));
  const open = t.mock.method(fs, 'open', () => assert.fail('overview opened a file'));
  const scan = t.mock.method(fs, 'readdir', () => assert.fail('overview scanned a directory'));
  const { body } = await request('/admin/overview');
  read.mock.restore();
  open.mock.restore();
  scan.mock.restore();
  assert.equal(body.recentJobs.length, 50);
  assert.deepEqual(body.jobCounts, { running: 0, queued: 0, completed: 51, failed: 1, cancelled: 2, total: 54 });
  assert.equal(body.recentJobs[0].id, cancelled);
  assert.equal(body.recentJobs[0].queueWaitMs, 1000);
  assert.equal(body.recentJobs[0].executionMs, null);
  assert.equal(body.recentJobs[1].id, restart);
  assert.equal(body.recentJobs[1].queueWaitMs, 200);
  assert.equal(body.recentJobs[2].queueWaitMs, 250);
  assert.equal(body.recentJobs[2].executionMs, 250);
  assert.ok(Number.isFinite(Date.parse(body.server.observedAt)) && body.server.uptimeSeconds >= 0);
  const restarted = (await request(`/admin/jobs/${restart}`)).body.job;
  assert.equal(restarted.error.code, 'server_restart');
  assert.equal(restarted.solverType, 'walrus');
  assert.ok(!JSON.stringify(restarted).includes('/internal'));
  const missing = (await request(`/admin/jobs/${unknownDates}`)).body.job;
  for (const field of ['createdAt', 'startedAt', 'finishedAt', 'queueWaitMs', 'executionMs']) assert.equal(missing[field], null);
});

test('running and queued jobs expose metadata and slots remain occupied during cancellation', async (t) => {
  const f = await fixture(t);
  const saved = process.env.ADMIN_BACKEND_API_TOKEN;
  process.env.ADMIN_BACKEND_API_TOKEN = admin;
  t.after(() => {
    if (saved === undefined) delete process.env.ADMIN_BACKEND_API_TOKEN;
    else process.env.ADMIN_BACKEND_API_TOKEN = saved;
  });
  const { request, submit, waitFor } = await f.serve();
  const running = await submit('TASK NAME: Alpha\n');
  const win1251 = Buffer.concat([Buffer.from('TASK NAME: '), Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x0a])]);
  const queued = await submit(win1251, 'win1251');
  const live = await waitFor(`/admin/jobs/${running}`, (body) => body.artifacts?.logs.preview?.includes('credential present='));
  assert.equal(live.job.status, 'running');
  assert.ok(live.job.executionMs >= 0 && live.job.queueWaitMs >= 0);
  assert.equal(live.job.taskName, 'Alpha');
  assert.equal(live.artifacts.result.preview, 'live result');
  assert.match(live.artifacts.logs.preview, /admin credential present=false/);
  const { body: { job: waiting, artifacts } } = await request(`/admin/jobs/${queued}`);
  assert.equal(waiting.status, 'queued');
  assert.equal(waiting.taskName, 'Привет');
  assert.equal(artifacts.configuration.preview, 'TASK NAME: Привет\n');
  assert.deepEqual(await fs.readFile(path.join(f.jobsDir, queued, 'start_from.txt')), win1251);
  assert.ok(waiting.queueWaitMs >= 0);
  assert.equal(waiting.executionMs, null);
  const listed = (await request('/tasks', beta)).body;
  assert.ok(listed.every((state) => !('adminMetadata' in state)));
  await request(`/tasks/${queued}`, beta, { method: 'DELETE' });
  const deletion = request(`/tasks/${running}`, beta, { method: 'DELETE' });
  const during = await waitFor('/admin/overview', (body) => body.jobCounts?.cancelled === 2);
  await deletion;
  assert.equal(during.jobCounts.running, 0);
  assert.deepEqual(during.scheduler, { occupiedSlots: 1, maxConcurrentTasks: 1, queueDepth: 0, maxQueuedTasks: 20 });
  assert.equal((await request(`/admin/jobs/${running}`)).body.job.status, 'cancelled');
});

test('details bound previews, preserve supported encodings and handle bad or absent state', async (t) => {
  const f = await fixture(t);
  const byteLimit = 256 * 1024;
  const prefix = Buffer.concat([Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), Buffer.alloc(byteLimit, 'x')]);
  const id = await f.job({
    status: 'completed', exitCode: 0, adminMetadata: { configEncoding: 'win1251' }, args: ['/private/path'],
  }, {
    'start_from.txt': prefix, 'rescalc.txt': '結果' + 'r'.repeat(byteLimit), 'logs.txt': 'x' + 'l'.repeat(64 * 1024),
  });
  const empty = await f.job({ status: 'failed', error: 'untrusted details /internal/secret' }, { 'rescalc.txt': '' });
  const missingState = await f.job(undefined, { 'rescalc.txt': 'available' });
  const corruptState = await f.job('{', { 'start_from.txt': 'UTF-8 ✓' });
  const symlink = await f.job({ status: 'completed' });
  await fs.symlink(path.join(f.jobsDir, id, 'rescalc.txt'), path.join(f.jobsDir, symlink, 'rescalc.txt'));
  const { request } = await f.serve();
  const { body, headers } = await request(`/admin/jobs/${id}`);
  assert.equal(headers.get('cache-control'), 'private, no-store');
  assert.equal(body.job.exitCode, 0);
  assert.equal(body.job.status, 'completed');
  assert.ok(!('args' in body.job));
  assert.ok(body.artifacts.configuration.preview.startsWith('Привет'));
  assert.equal(body.artifacts.configuration.sizeBytes, prefix.length);
  assert.equal(body.artifacts.configuration.preview.length, byteLimit);
  assert.ok(body.artifacts.result.preview.startsWith('結果'));
  assert.equal(Buffer.byteLength(body.artifacts.result.preview), byteLimit);
  assert.equal(body.artifacts.logs.preview, 'l'.repeat(64 * 1024));
  assert.ok(Object.values(body.artifacts).every((artifact) => artifact.exists && artifact.truncated));
  const failed = (await request(`/admin/jobs/${empty}`)).body;
  assert.deepEqual(failed.job.error, { code: 'job_failed', message: 'The job failed.' });
  assert.deepEqual(failed.artifacts.result, { exists: true, preview: '', sizeBytes: 0, truncated: false });
  const missing = { exists: false, preview: null, sizeBytes: null, truncated: false };
  assert.deepEqual(failed.artifacts.logs, missing);
  assert.equal((await request(`/admin/jobs/${missingState}`)).body.job.status, 'unknown');
  assert.equal((await request(`/admin/jobs/${corruptState}`)).body.artifacts.configuration.preview, 'UTF-8 ✓');
  assert.deepEqual((await request(`/admin/jobs/${symlink}`)).body.artifacts.result, missing);
  assert.equal((await request('/admin/jobs/not-a-uuid')).status, 400);
  assert.equal((await request('/admin/jobs/%2e%2e%2f.env')).status, 400);
  assert.equal((await request('/admin/jobs/%FF')).status, 400);
  assert.equal((await request(`/admin/jobs/${randomUUID()}`)).status, 404);
});

test('artifact previews honor a short read when a file shrinks and bound reads if it grows', async () => {
  for (const [tail, position] of [[false, 0], [true, 6]]) {
    let closed = false;
    const artifact = await readArtifact('fixture', { limit: 4, tail }, async () => ({
      stat: async () => ({ size: 10, isFile: () => true }),
      read: async (buffer, offset, length, requestedPosition) => {
        assert.equal(length, 4);
        assert.equal(requestedPosition, position);
        buffer.write('X', offset);
        return { bytesRead: 1 };
      },
      close: async () => { closed = true; },
    }));
    assert.deepEqual(artifact, { exists: true, preview: 'X', sizeBytes: 10, truncated: true });
    assert.ok(closed);
  }
});

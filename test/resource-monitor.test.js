'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createResourceSampler } = require('../resource-monitor');

function fixture(t, platform = 'linux', { privateNamespace = false } = {}) {
  const group = privateNamespace ? '/system.slice/docker-test.scope' : '/work';
  const mount = '/sys/fs/cgroup';
  const prefix = privateNamespace ? mount : mount + group;
  const values = new Map([
    ['/proc/self/cgroup', '0::' + (privateNamespace ? '/' : group)],
    ['/proc/self/mountinfo', `12 1 0:4 ${privateNamespace ? group : '/'} ${mount} ro - cgroup2 cgroup rw`],
    [prefix + '/cpu.stat', 'usage_usec 1000000\nuser_usec 9000'],
    [prefix + '/cpu.max', '250000 100000'],
    [prefix + '/cpuset.cpus.effective', '0-2,5'],
    [prefix + '/memory.current', '44100'],
    [prefix + '/memory.max', '88100'],
  ]);
  let clock = 1_000_000_000n;
  let diskFails = false;
  let tick;
  let cleared = 0;
  let diskReads = 0;
  const sampler = createResourceSampler('/test/jobs', {
    platform,
    readFile(file) {
      if (!values.has(file)) throw new Error('Metric is missing');
      return values.get(file);
    },
    statfs(dir, options) {
      assert.equal(dir, '/test/jobs');
      assert.deepEqual(options, { bigint: true });
      diskReads++;
      if (diskFails) throw new Error('Disk unavailable');
      return { bsize: 4096n, blocks: 1000n, bavail: 200n, bfree: 300n };
    },
    monotonicNow: () => clock,
    setTimer(callback, interval) {
      assert.equal(interval, 2000);
      tick = callback;
      return 81;
    },
    clearTimer(timer) { assert.equal(timer, 81); cleared++; },
  });
  t.after(() => sampler.stop());
  return {
    ...sampler, tick, set: (name, value) => values.set(prefix + '/' + name, value),
    remove: (name) => values.delete(prefix + '/' + name),
    advance: () => { clock += 2_000_000_000n; },
    failDisk: () => { diskFails = true; },
    timerClears: () => cleared,
    diskReads: () => diskReads,
  };
}

test('cgroup v2 reports quota, memory, jobs filesystem and monotonic CPU deltas', async (t) => {
  const f = fixture(t);
  await f.sample();
  assert.deepEqual(f.snapshot(), {
    cpu: { scope: 'cgroup-v2', usageCores: null, capacityCores: 2.5 },
    memory: { scope: 'cgroup-v2', usageBytes: 44100, limitBytes: 88100 },
    disk: { scope: 'jobs-filesystem', totalBytes: 4096000, availableBytes: 819200 },
  });
  f.advance();
  f.set('cpu.stat', 'usage_usec 4500000');
  f.set('cpu.max', 'max 100000');
  f.set('memory.max', 'max');
  f.tick();
  await f.sample();
  assert.equal(f.snapshot().cpu.usageCores, 1.75);
  assert.equal(f.snapshot().cpu.capacityCores, 4);
  assert.equal(f.snapshot().memory.limitBytes, null);
  f.set('cpu.stat', 'usage_usec 100');
  f.advance();
  await f.sample();
  assert.equal(f.snapshot().cpu.usageCores, null, 'counter reset invalidates the interval');
});

test('malformed and missing metrics degrade independently in a private cgroup namespace', async (t) => {
  const f = fixture(t, 'linux', { privateNamespace: true });
  await f.sample();
  assert.equal(f.snapshot().memory.usageBytes, 44100);
  f.failDisk();
  f.remove('cpu.stat');
  f.remove('cpuset.cpus.effective');
  f.set('cpu.max', 'max 100000');
  f.set('memory.current', 'invalid');
  f.set('memory.max', '100000');
  await f.sample();
  assert.deepEqual(f.snapshot(), {
    cpu: { scope: 'cgroup-v2', usageCores: null, capacityCores: null },
    memory: { scope: 'cgroup-v2', usageBytes: null, limitBytes: 100000 },
    disk: { scope: 'jobs-filesystem', totalBytes: null, availableBytes: null },
  });
  f.remove('cpu.max');
  f.set('cpuset.cpus.effective', '0-1,4');
  await f.sample();
  assert.equal(f.snapshot().cpu.capacityCores, 3);
});

test('unsupported platforms still sample disk and stopping clears the timer exactly once', async (t) => {
  const f = fixture(t, 'darwin');
  await f.sample();
  assert.deepEqual(f.snapshot().cpu, { scope: null, usageCores: null, capacityCores: null });
  assert.deepEqual(f.snapshot().memory, { scope: null, usageBytes: null, limitBytes: null });
  assert.equal(f.snapshot().disk.availableBytes, 819200);
  const reads = f.diskReads();
  f.stop();
  f.stop();
  f.tick();
  await f.sample();
  assert.equal(f.timerClears(), 1);
  assert.equal(f.diskReads(), reads);
});

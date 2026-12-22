'use strict';

const fs = require('node:fs/promises');
const posix = require('node:path').posix;

async function available(operation) {
  try { return await operation(); } catch { return null; }
}

function cgroupPath(membership, mountinfo) {
  const group = membership?.match(/^0::(\/.*)$/m)?.[1];
  if (!group || !mountinfo) return null;
  const unescape = (value) => value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  const mounts = mountinfo.split('\n').filter((line) => line.includes(' - cgroup2 '));
  for (const mount of mounts) {
    const [, , , encodedRoot, encodedTarget] = mount.split(' ');
    if (!encodedRoot || !encodedTarget) continue;
    const root = unescape(encodedRoot);
    const target = unescape(encodedTarget);
    // A private namespace can expose its own cgroup as /.
    if (group === '/' || group === root) return target;
    if (root === '/' || group.startsWith(root + '/')) return posix.join(target, group.slice(root.length));
  }
  return null;
}

function unsigned(value) {
  return /^\d+$/.test(value ?? '') ? BigInt(value) : null;
}

function countCpuSet(value) {
  if (!value) return null;
  let count = 0;
  let previousEnd = -1;
  // Linux emits a sorted, nonoverlapping list such as 0-3,8,10-11.
  for (const range of value.split(',')) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(range);
    if (!match) return null;
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (!Number.isSafeInteger(end) || start <= previousEnd || end < start) return null;
    count += end - start + 1;
    previousEnd = end;
  }
  return Number.isSafeInteger(count) ? count : null;
}

function quotaCores(value) {
  const match = /^(\d+)\s+(\d+)$/.exec(value ?? '');
  if (!match) return null;
  const quota = Number(match[1]);
  const period = Number(match[2]);
  return Number.isSafeInteger(quota) && Number.isSafeInteger(period) && quota > 0 && period > 0
    ? quota / period : null;
}

function emptySnapshot() {
  return {
    cpu: { scope: null, usageCores: null, capacityCores: null },
    memory: { scope: null, usageBytes: null, limitBytes: null },
    disk: { scope: 'jobs-filesystem', totalBytes: null, availableBytes: null },
  };
}

function createResourceSampler(jobsDir, {
  platform = process.platform, readFile = fs.readFile, statfs = fs.statfs,
  monotonicNow = process.hrtime.bigint, setTimer = setInterval, clearTimer = clearInterval,
} = {}) {
  let metrics = emptySnapshot();
  let previousCpu;
  let pending;
  let stopped = false;
  const read = (file) => available(async () => (await readFile(file, 'utf8')).trim());
  const locate = platform === 'linux'
    ? Promise.all([read('/proc/self/cgroup'), read('/proc/self/mountinfo')])
      .then(([membership, mounts]) => cgroupPath(membership, mounts))
    : Promise.resolve(null);

  async function collect() {
    const next = emptySnapshot();
    const group = await locate;
    const disk = available(() => statfs(jobsDir, { bigint: true }));
    if (group) {
      const [stat, quota, cpuset, memory, limit] = await Promise.all(
        ['cpu.stat', 'cpu.max', 'cpuset.cpus.effective', 'memory.current', 'memory.max']
          .map((name) => read(posix.join(group, name))),
      );
      next.cpu.scope = next.memory.scope = 'cgroup-v2';
      const usage = unsigned(stat?.match(/^usage_usec\s+(\d+)$/m)?.[1]);
      if (usage !== null) {
        const now = monotonicNow();
        if (previousCpu && now > previousCpu.now && usage >= previousCpu.usage) {
          next.cpu.usageCores = Number(usage - previousCpu.usage) * 1000 / Number(now - previousCpu.now);
        }
        previousCpu = { now, usage };
      } else {
        previousCpu = undefined;
      }
      const capacities = [quotaCores(quota), countCpuSet(cpuset)].filter((value) => value !== null);
      if (capacities.length) next.cpu.capacityCores = Math.min(...capacities);
      const usageBytes = unsigned(memory);
      const limitBytes = unsigned(limit);
      if (usageBytes !== null && usageBytes <= BigInt(Number.MAX_SAFE_INTEGER)) next.memory.usageBytes = Number(usageBytes);
      if (limitBytes !== null && limitBytes <= BigInt(Number.MAX_SAFE_INTEGER)) next.memory.limitBytes = Number(limitBytes);
    }
    const space = await disk;
    if (space) {
      next.disk.totalBytes = Number(space.bsize * space.blocks);
      next.disk.availableBytes = Number(space.bsize * space.bavail);
    }
    if (!stopped) metrics = next;
  }

  function sample() {
    if (stopped) return Promise.resolve();
    if (!pending) pending = collect().finally(() => { pending = undefined; });
    return pending;
  }

  const tick = () => sample().catch(() => {});
  tick();
  const timer = setTimer(tick, 2000);
  timer.unref?.();
  return {
    sample,
    snapshot: () => metrics,
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimer(timer);
    },
  };
}

module.exports = { createResourceSampler };

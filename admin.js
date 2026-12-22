'use strict';

const express = require('express');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function duration(start, end) {
  return start !== null && end !== null && end >= start ? end - start : null;
}

function jobMetadata(id, task, now) {
  const created = timestamp(task?.createdAt);
  const started = timestamp(task?.startedAt);
  const finished = timestamp(task?.finishedAt);
  const status = task?.status ?? 'unknown';
  const iso = (value) => value === null ? null : new Date(value).toISOString();
  return {
    id,
    taskName: typeof task?.adminMetadata?.taskName === 'string' ? task.adminMetadata.taskName : null,
    solverType: typeof task?.walrusPath === 'string' && task.walrusPath ? 'walrus' : null,
    status,
    createdAt: iso(created),
    startedAt: iso(started),
    finishedAt: iso(finished),
    queueWaitMs: duration(created, started ?? (status === 'queued' ? now : finished)),
    executionMs: duration(started, status === 'running' ? now : finished),
    exitCode: Number.isInteger(task?.exitCode) ? task.exitCode : null,
  };
}

function jobError(task) {
  // Persisted errors may contain native arguments, filesystem paths, or OS diagnostics.
  const error = typeof task?.error === 'string' ? task.error : '';
  if (error.startsWith('Interrupted by server restart')) {
    return { code: 'server_restart', message: 'Interrupted by server restart.' };
  }
  if (error.startsWith('Interrupted by server shutdown')) {
    return { code: 'server_shutdown', message: 'Interrupted by server shutdown.' };
  }
  if (/^Task exceeded the runtime limit of \d+ s$/.test(error)) {
    return { code: 'runtime_limit', message: 'The job exceeded its runtime limit.' };
  }
  if (error.startsWith('Walrus exited with code ')) {
    return { code: 'solver_exit', message: 'The solver exited unsuccessfully.' };
  }
  if (task?.status === 'failed') return { code: 'job_failed', message: 'The job failed.' };
  return error ? { code: 'job_warning', message: 'The server recorded a warning for this job.' } : null;
}

async function readArtifact(file, { limit, tail = false, encoding = 'utf-8' }, open = fs.open) {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ELOOP') {
      return { exists: false, preview: null, sizeBytes: null, truncated: false };
    }
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { exists: false, preview: null, sizeBytes: null, truncated: false };
    const sizeBytes = stat.size;
    const buffer = Buffer.alloc(Math.min(sizeBytes, limit));
    const position = tail ? sizeBytes - buffer.length : 0;
    const bytesRead = buffer.length ? (await handle.read(buffer, 0, buffer.length, position)).bytesRead : 0;
    return {
      exists: true,
      preview: new TextDecoder(encoding, { ignoreBOM: true }).decode(buffer.subarray(0, bytesRead)),
      sizeBytes,
      truncated: bytesRead < sizeBytes,
    };
  } finally {
    await handle.close();
  }
}

function createAdminRouter({ authenticate, jobsDir, tasks, taskIdPattern, files, status, scheduler, resources }) {
  const router = express.Router();
  router.use(authenticate);

  router.get('/overview', (_req, res) => {
    const now = Date.now();
    const serverStatus = status();
    const jobCounts = { running: 0, queued: 0, completed: 0, failed: 0, cancelled: 0, total: tasks.size };
    const recent = [];
    for (const task of tasks.values()) {
      jobCounts[task.status]++;
      recent.push({ task, created: timestamp(task.createdAt) ?? -Infinity });
    }
    recent.sort((a, b) => b.created - a.created || a.task.id.localeCompare(b.task.id));
    res.status(serverStatus === 'ok' ? 200 : 503).json({
      server: { status: serverStatus, observedAt: new Date(now).toISOString(), uptimeSeconds: process.uptime() },
      resources: resources(),
      scheduler: scheduler(),
      jobCounts,
      recentJobs: recent.slice(0, 50).map(({ task }) => jobMetadata(task.id, task, now)),
    });
  });

  router.get('/jobs/:id', async (req, res) => {
    const { id } = req.params;
    if (!taskIdPattern.test(id)) return res.status(400).json({ error: 'Invalid task ID' });
    if (!['ok', 'stopping'].includes(status())) return res.status(503).json({ error: 'Server not ready' });
    const dir = path.join(jobsDir, id);
    const task = tasks.get(id);
    const stat = await fs.lstat(dir).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if ((!stat && !task) || (stat && !stat.isDirectory())) return res.status(404).json({ error: 'Task not found' });
    const now = Date.now();
    const job = { ...jobMetadata(id, task, now), error: jobError(task) };
    const encoding = task?.adminMetadata?.configEncoding === 'win1251' ? 'windows-1251' : 'utf-8';
    const [configuration, result, logs] = await Promise.all([
      readArtifact(path.join(dir, files.config), { limit: 256 * 1024, encoding }),
      readArtifact(path.join(dir, files.result), { limit: 256 * 1024 }),
      readArtifact(path.join(dir, files.log), { limit: 64 * 1024, tail: true }),
    ]);
    return res.json({ job, artifacts: { configuration, result, logs } });
  });

  router.use((_req, res) => res.status(404).json({ error: 'Admin route not found' }));
  router.use((error, _req, res, _next) => error instanceof URIError
    ? res.status(400).json({ error: 'Invalid request path' })
    : res.status(500).json({ error: 'Unable to read admin data' }));
  return router;
}

module.exports = { createAdminRouter, readArtifact };

'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const project = 'bodealer-server';
const revision = 'a'.repeat(40);
const previous = `${'b'.repeat(40)}.12345678`;
const repo = path.join(__dirname, '..');

function deploy(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bodealer-deploy-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const deployment = path.join(root, '.deploy');
  const metadata = path.join(deployment, 'last-good');
  const envFile = path.join(root, '.env');
  const jobs = path.join(root, 'jobs');
  fs.mkdirSync(jobs);
  fs.writeFileSync(path.join(jobs, 'existing-result'), 'preserve this result');
  fs.writeFileSync(envFile, 'BACKEND_API_TOKEN=fixture-token\n');
  fs.copyFileSync(path.join(repo, 'docker-compose.yml'), path.join(root, 'docker-compose.yml'));
  if (!options.first) {
    const release = path.join(deployment, 'releases', previous);
    fs.mkdirSync(release, { recursive: true });
    fs.writeFileSync(metadata, `${previous}\n`);
    fs.copyFileSync(path.join(root, 'docker-compose.yml'), path.join(release, 'docker-compose.yml'));
    fs.writeFileSync(path.join(release, 'compose.image.yml'), `services:\n  api:\n    image: ${project}-api:${previous}\n`);
  }
  fs.writeFileSync(path.join(root, 'flock'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'docker'), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const root = process.env.FIXTURE_ROOT;
const opts = JSON.parse(process.env.FIXTURE_OPTIONS);
fs.appendFileSync(path.join(root, 'commands'), JSON.stringify(args) + '\\n');
switch (args[0]) {
  case 'ps': console.log('abc1'); break;
  case 'inspect': {
    const template = args[2];
    if (template.includes('.Mounts')) console.log('bodealer-server_jobs');
    else if (template.includes('project.config_files')) console.log(path.join(root, 'docker-compose.yml'));
    else if (template.includes('config-hash')) console.log('original-hash');
    else if (template.includes('.Image')) console.log('sha256:original');
    else if (template.includes('.State.Health')) console.log(args[3] === 'def2' && opts.rollbackUnhealthy ? 'unhealthy' : 'healthy');
    else process.exit(2);
    break;
  }
  case 'image':
    if (!['inspect', 'tag'].includes(args[1])) process.exit(2);
    break;
  case 'compose': {
    const command = args.find((arg) => ['config', 'build', 'up', 'ps'].includes(arg));
    const candidate = args.some((arg) => arg.includes('${revision}'));
    if (command === 'config') {
      if (args.includes('--hash')) console.log('api ' + (opts.changedOriginal ? 'different-hash' : 'original-hash'));
      else console.log(JSON.stringify({ services: { api: { volumes: [{ type: 'volume', source: 'jobs', target: '/app/jobs' }] } },
        volumes: { jobs: { name: opts.wrongVolume && candidate ? 'other_jobs' : 'bodealer-server_jobs' } } }));
    } else if (command === 'build') process.exit(opts.buildFails ? 1 : 0);
    else if (command === 'up') process.exit(candidate && opts.healthFails ? 1 : 0);
    else if (command === 'ps') console.log(candidate ? 'def1' : 'def2');
    else process.exit(2);
    break;
  }
  default: process.exit(2);
}
`, { mode: 0o700 });

  const archive = spawnSync('tar', ['-cf', '-', '-C', repo, 'docker-compose.yml']);
  assert.equal(archive.status, 0, archive.stderr.toString());
  // Run the actual script against a temporary production directory.
  const script = fs.readFileSync(path.join(repo, 'scripts/deploy-production.sh'), 'utf8')
    .replace('root=/opt/bodealer/bodealer-server', 'root=$FIXTURE_ROOT');
  const result = spawnSync('bash', ['-c', script, '--', project, revision], {
    input: archive.stdout,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${root}:${process.env.PATH}`, FIXTURE_ROOT: root, FIXTURE_OPTIONS: JSON.stringify(options) },
  });
  const output = result.stdout + result.stderr;
  assert.equal(fs.readFileSync(envFile, 'utf8'), 'BACKEND_API_TOKEN=fixture-token\n');
  assert.equal(fs.readFileSync(path.join(jobs, 'existing-result'), 'utf8'), 'preserve this result');
  assert.doesNotMatch(output, /fixture-token/);
  const commands = fs.readFileSync(path.join(root, 'commands'), 'utf8').trim().split('\n').map(JSON.parse);
  const activations = commands.filter((args) => args.includes('up'));
  for (const args of activations) {
    assert.deepEqual(args.slice(0, 5), ['compose', '--project-name', project, '--env-file', envFile]);
    assert.deepEqual(args.slice(args.indexOf('up')), [
      'up', '--detach', '--no-deps', '--no-build', '--pull', 'never', '--force-recreate', '--wait', '--wait-timeout', '120', 'api',
    ]);
  }
  return {
    status: result.status, output, activations, commands, root,
    lastGood: fs.existsSync(metadata) ? fs.readFileSync(metadata, 'utf8').trim() : null,
  };
}

test('a healthy deployment records its uniquely tagged release and retains the previous release', (t) => {
  const run = deploy(t);
  assert.equal(run.status, 0, run.output);
  assert.match(run.lastGood, new RegExp(`^${revision}\\.`));
  assert.equal(run.activations.length, 1);
  assert.ok(fs.existsSync(path.join(run.root, '.deploy', 'releases', previous, 'compose.image.yml')));
  const override = fs.readFileSync(path.join(run.root, '.deploy', 'releases', run.lastGood, 'compose.image.yml'), 'utf8');
  assert.match(override, new RegExp(`image: ${project}-api:${revision}\\.`));
});

test('a failed candidate health check restores the previous release without rebuilding it', (t) => {
  const run = deploy(t, { healthFails: true });
  assert.equal(run.status, 1);
  assert.match(run.output, /Rollback succeeded/);
  assert.equal(run.lastGood, previous);
  assert.equal(run.activations.length, 2);
  assert.ok(run.activations[1].some((arg) => arg.endsWith(`${previous}/compose.image.yml`)));
  assert.equal(run.commands.filter((args) => args.includes('build')).length, 1);
});

test('the initial healthy API is snapshotted from its existing image and can be restored', (t) => {
  const run = deploy(t, { first: true, healthFails: true });
  assert.equal(run.status, 1);
  assert.match(run.output, /Saved the healthy initial API/);
  assert.match(run.output, /Rollback succeeded/);
  assert.match(run.lastGood, /^initial\./);
  assert.ok(run.commands.some((args) => args.join(' ') === `image tag sha256:original ${project}-api:${run.lastGood}`));
  assert.ok(run.activations[1].some((arg) => arg.endsWith(`${run.lastGood}/compose.image.yml`)));
});

test('a failed rollback reports the failure and retains last known-good metadata', (t) => {
  const run = deploy(t, { healthFails: true, rollbackUnhealthy: true });
  assert.equal(run.status, 1);
  assert.match(run.output, /Rollback failed/);
  assert.equal(run.lastGood, previous);
});

for (const [scenario, options, message] of [
  ['build failure', { buildFails: true }, /Building api/],
  ['jobs volume mismatch', { wrongVolume: true }, /would change the existing/],
  ['unverified initial config', { first: true, changedOriginal: true }, /differs from the running API/],
]) {
  test(`${scenario} leaves the existing API in place`, (t) => {
    const run = deploy(t, options);
    assert.equal(run.status, 1);
    assert.match(run.output, message);
    assert.equal(run.activations.length, 0);
  });
}

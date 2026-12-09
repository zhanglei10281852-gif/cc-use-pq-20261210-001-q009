import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Archive } from '../src/evidence/archive.mjs';
import { evidenceServer } from '../src/http/evidence.mjs';

const root = await mkdtemp(join(tmpdir(), 'sortline-acceptance-'));
const archive = new Archive(join(root, 'evidence'));
const maxMilliseconds = 30000;
const maxRssKiB = 256 * 1024;

function cli(args, expectedCode) {
  const result = spawnSync(process.execPath, ['src/cli.mjs', ...args], {
    encoding: 'utf8',
    timeout: maxMilliseconds,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedCode, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function run(candidate, disposition, extra = []) {
  return cli([
    'assess', '--suite', 'fixtures/intake.json', '--reference', 'build/reference.elf',
    '--candidate', 'build/' + candidate + '.elf', '--store', archive.root, ...extra,
  ], disposition);
}

async function verifyEndpoints(blockedId) {
  const server = evidenceServer(archive);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  try {
    const response = await fetch(endpoint + '/reports/' + blockedId);
    assert.equal(response.status, 200);
    const report = await response.json();
    const changed = report.cases.find(({ id }) => id === 'reflective');
    assert.equal(changed.candidate.observedRoute, 'optical');
    assert.equal(changed.reference.observedRoute, 'optical');
    assert.ok(changed.candidate.buildPath.includes('uncertain'));
    assert.ok(changed.reference.buildPath.includes('valid'));
    assert.equal(report.summary.decision, 'blocked');
    const verification = await fetch(endpoint + '/reports/' + blockedId + '/verify');
    assert.equal(verification.status, 200);
    const decoded = await verification.json();
    assert.equal(decoded.traces.length, 10);
    assert.equal(decoded.controllers.length, 2);
    return { observedRoute: changed.candidate.observedRoute, pathChanged: changed.pathChanged };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

try {
  const started = performance.now();
  const signals = cli(['doctor'], 0);
  assert.equal(signals.node, '22.23.4');
  const clean = run('reference', 0);
  const blocked = run('rollout', 3);
  const interrupted = run('interrupted', 4);
  const bounded = run('rollout', 4, ['--trace-bytes', '128']);
  const repeated = run('rollout', 3);
  assert.equal(clean.counts.approved, 5);
  assert.deepEqual(blocked.affected, ['reflective']);
  assert.deepEqual(interrupted.affected, ['reflective']);
  assert.equal(bounded.counts.inconclusive, 5);
  assert.equal(repeated.outcome, 'reused');
  assert.equal(repeated.id, blocked.id);
  const stopped = await archive.read(interrupted.id);
  assert.equal(stopped.cases[1].candidate.capture.exitCode, 71);
  const clipped = await archive.read(bounded.id);
  assert.ok(clipped.cases.every(({ candidate }) => candidate.capture.traceBytes === 128));
  const endpoint = await verifyEndpoints(blocked.id);
  const delta = cli(['compare', '--before', blocked.id, '--after', clean.id, '--store', archive.root], 0);
  assert.equal(delta.counts.cleared, 1);
  const observedMilliseconds = Math.round(performance.now() - started);
  const rssKiB = process.resourceUsage().maxRSS;
  assert.ok(observedMilliseconds < maxMilliseconds, 'acceptance scenarios exceeded time budget');
  assert.ok(rssKiB < maxRssKiB, 'review process exceeded RSS budget');
  console.log(JSON.stringify({
    toolchain: signals,
    baseline: clean.decision,
    sameOutputDifferentPath: endpoint,
    candidate: blocked.decision,
    earlyExit: interrupted.decision,
    truncated: bounded.decision,
    recovered: delta.counts.cleared,
    comparisonId: blocked.id,
    elapsedMilliseconds: observedMilliseconds,
    reviewProcessPeakRssKiB: rssKiB,
  }));
} finally {
  await rm(root, { recursive: true, force: true });
}


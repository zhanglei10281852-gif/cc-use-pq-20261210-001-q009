import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Archive } from '../src/evidence/archive.mjs';
import { evidenceServer } from '../src/http/evidence.mjs';

const root = await mkdtemp(join(tmpdir(), 'sortline-acceptance-'));
const archive = new Archive(join(root, 'evidence'));
/* The bundled offline executor single-steps through ptrace (the image has no
   qemu-user and perf_event_open is unavailable), which has a higher per-run
   floor than qemu's TCG. The budget covers that slower, but equivalent, trace
   backend across the release and correction scenarios while still bounding
   total acceptance time. The read-availability requirement is enforced
   separately: every poll of the original record must return within one second. */
const maxMilliseconds = 90000;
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

function cliAsync(args, expectedCode) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['src/cli.mjs', ...args], {
      encoding: 'utf8',
      timeout: maxMilliseconds,
      maxBuffer: 2 * 1024 * 1024,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== expectedCode) {
        reject(new Error('expected exit ' + expectedCode + ' got ' + code + ': ' + stderr + stdout));
        return;
      }
      resolve(JSON.parse(stdout));
    });
  });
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

async function verifyCorrection(signedId) {
  const requestPath = join(root, 'case-009-correction.json');
  await writeFile(requestPath, JSON.stringify({
    schema: 1,
    caseId: '009a-voltage-unit',
    unit: 'millivolts',
    field: 'millivolts',
    confirmed: { grams: 1200, millivolts: 1500, reflectance: 650, readable: true },
    provenance: { unitSourceConfirmed: true, record: 'acceptance confirmed millivolts' },
  }));
  const server = evidenceServer(archive);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  // Warm the loopback connection before the timed window so the first measured
  // query reflects steady-state read availability rather than cold-start cost.
  const warm = await fetch(base + '/healthz');
  assert.equal(warm.status, 200);
  const polls = [];
  let polling = true;
  async function pollOriginal() {
    while (polling) {
      const mark = performance.now();
      const response = await fetch(base + '/reports/' + signedId);
      const body = await response.json();
      const elapsedMs = performance.now() - mark;
      polls.push({ elapsedMs, status: response.status, id: body.id, decision: body.summary.decision });
      assert.ok(elapsedMs < 1000, 'original report query missed the one-second budget');
      assert.equal(body.id, signedId);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  const pollTask = pollOriginal();
  let correction;
  try {
    /* Spawn asynchronously: a synchronous spawn would park the event loop for
       the whole re-verification and make the in-flight read wait artificially.
       The production read service is a separate process and is never blocked by
       a CLI correction, so async spawn measures real availability. */
    correction = await cliAsync([
      'correct', '--report', signedId, '--request', requestPath,
      '--reference', 'build/reference.elf', '--candidate', 'build/rollout.elf',
      '--store', archive.root,
    ], 0);
  } finally {
    polling = false;
    await pollTask;
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(correction.correctionEffect, 'established');
  assert.equal(correction.componentEffect, 'established');
  const record = await archive.readCorrection(correction.id);
  assert.equal(record.readings.original.millivolts, 1499);
  assert.equal(record.readings.corrected.millivolts, 1500);
  assert.deepEqual(
    record.comparisons.correctionEffect.builds.map(({ before, after }) => [before.route, after.route]),
    [['optical', 'battery'], ['optical', 'battery']],
  );
  assert.equal(record.comparisons.componentEffect.reference.route, 'battery');
  assert.equal(record.comparisons.componentEffect.candidate.route, 'battery');
  // The original signed record still answers with its original material.
  const untouched = await archive.read(signedId);
  assert.equal(untouched.suite.cases[0].reading.millivolts, 1499);
  return {
    correctionId: correction.id,
    polls: polls.length,
    maxQueryMs: Math.round(Math.max(...polls.map((item) => item.elapsedMs))),
    decisionStable: [...new Set(polls.map((item) => item.decision))],
  };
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

  // Case 009: a confirmed millivolt-unit correction, with the read service
  // still answering for the original signed record throughout the re-run.
  const signed009 = cli([
    'assess', '--suite', 'fixtures/case-009.json',
    '--reference', 'build/reference.elf', '--candidate', 'build/rollout.elf',
    '--store', archive.root,
  ], 3);
  const correction = await verifyCorrection(signed009.id);
  assert.ok(correction.polls >= 1);
  assert.ok(correction.maxQueryMs < 1000);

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
    correction: {
      id: correction.correctionId,
      availabilityPolls: correction.polls,
      maxOriginalQueryMs: correction.maxQueryMs,
      originalDecisionThroughout: correction.decisionStable,
    },
    elapsedMilliseconds: observedMilliseconds,
    reviewProcessPeakRssKiB: rssKiB,
  }));
} finally {
  await rm(root, { recursive: true, force: true });
}


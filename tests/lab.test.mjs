import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Archive } from '../src/evidence/archive.mjs';
import { operatorNote } from '../src/evidence/operator-note.mjs';
import { excerpt } from '../src/evidence/excerpt.mjs';
import { review } from '../src/evidence/review.mjs';
import { assess } from '../src/release/assess.mjs';
import { compareReports } from '../src/release/history.mjs';
import { evidenceServer } from '../src/http/evidence.mjs';

const suitePath = 'fixtures/intake.json';
const referencePath = 'build/reference.elf';
const candidatePath = 'build/rollout.elf';

async function workspace(t) {
  const path = await mkdtemp(join(tmpdir(), 'sortline-lab-test-'));
  t.after(() => rm(path, { force: true, recursive: true }));
  return path;
}

async function singleCase(root, key = 'reflective') {
  const original = JSON.parse(await readFile(suitePath, 'utf8'));
  const selected = original.cases.find(({ id }) => id === key);
  const path = join(root, key + '.json');
  await writeFile(path, JSON.stringify({ ...original, cases: [selected] }));
  return path;
}

test('QEMU assessment, trace verification, handoff and later reconciliation use the same runtime facts', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const request = { archive, suitePath, referencePath, candidatePath };
  const start = performance.now();
  const blocked = await assess(request);
  assert.equal(blocked.outcome, 'created');
  assert.equal(blocked.report.summary.decision, 'blocked');
  assert.deepEqual(blocked.report.summary.affected, ['reflective']);
  assert.deepEqual(blocked.report.summary.counts, { approved: 4, inconclusive: 0, blocked: 1 });
  assert.ok(performance.now() - start < 30000);
  const disputed = blocked.report.cases[1];
  assert.equal(disputed.reference.capture.stdout, 'optical\n');
  assert.equal(disputed.candidate.capture.stdout, 'optical\n');
  assert.equal(disputed.reference.analysis.phase, 'valid');
  assert.equal(disputed.candidate.analysis.phase, 'uncertain');
  assert.equal(disputed.reference.analysis.cues[2].symbol, 'optical_lane');
  assert.equal(disputed.candidate.analysis.cues[2].symbol, 'optical_lane');
  assert.ok(disputed.candidate.analysis.cycleInstructionCount > 10);
  assert.ok(disputed.candidate.capture.traceBytes < blocked.report.limits.traceBytes);
  assert.equal(disputed.pathChanged, true);

  const verified = await review(archive, blocked.report.id);
  assert.equal(verified.traces.length, 10);
  assert.equal(verified.controllers[1].sha256, blocked.report.controllers.candidate.sha256);
  assert.equal(verified.results[1].disposition, 'blocked');
  const clipped = await excerpt(archive, blocked.report.id, {
    caseId: 'reflective', role: 'candidate', event: 'uncertain', radius: 1,
  });
  assert.equal(clipped.trace, '002-candidate.trace');
  assert.equal(clipped.lines.length, 3);
  assert.equal(clipped.lines[1].probe.symbol, 'uncertain_scan');
  assert.ok(clipped.lines[1].text.includes(clipped.lines[1].probe.pc));
  await assert.rejects(excerpt(archive, blocked.report.id, {
    caseId: 'reflective', role: 'candidate', event: 'battery', radius: 1,
  }), /not observed/);
  const note = await operatorNote(archive, blocked.report.id);
  assert.ok(note.includes('## reflective · 阻止放行'));
  assert.ok(note.includes('读数待核查 → 光伏材料'));
  assert.ok(note.includes('可放行 4 个，阻止放行 1 个，证据不足 0 个。'));

  const repaired = await assess({ ...request, candidatePath: referencePath });
  assert.equal(repaired.report.summary.decision, 'approved');
  const diff = await compareReports(archive, blocked.report.id, repaired.report.id);
  assert.deepEqual(diff.counts, {
    same: 4, cleared: 1, 'new-concern': 0, 'now-confirmed': 0, 'now-unverified': 0,
  });
  assert.equal(diff.cases[1].before.route, diff.cases[1].after.route);
  assert.ok(diff.cases[1].changes.includes('stage'));
  assert.ok(!diff.cases[1].changes.includes('route'));
  const reused = await assess(request);
  assert.equal(reused.outcome, 'reused');
  assert.deepEqual(reused.report, blocked.report);
  assert.equal((await archive.list({ limit: 1 })).length, 1);
  assert.equal((await archive.list()).length, 2);
});

test('short capture and guest exit create distinct evidence records and recover through a new assessment', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const request = {
    archive, suitePath: await singleCase(root), referencePath, candidatePath: 'build/interrupted.elf',
  };
  const short = await assess({ ...request, limits: { traceBytes: 64 } });
  const interrupted = await assess(request);
  assert.equal(short.report.summary.decision, 'inconclusive');
  assert.equal(short.report.cases[0].reference.capture.traceBytes, 64);
  assert.equal(short.report.cases[0].reference.capture.termination, 'trace-limit');
  assert.equal(short.report.cases[0].candidate.analysis.closed, false);
  assert.equal(interrupted.report.summary.decision, 'inconclusive');
  assert.equal(interrupted.report.cases[0].reference.analysis.state, 'verified');
  const candidate = interrupted.report.cases[0].candidate;
  assert.equal(candidate.capture.termination, 'guest-error');
  assert.equal(candidate.capture.exitCode, 71);
  assert.deepEqual(candidate.analysis.path, ['begin']);
  assert.equal(candidate.analysis.phase, null);
  const recovered = await assess({ ...request, candidatePath: referencePath });
  assert.equal(recovered.report.summary.decision, 'approved');
  assert.equal((await review(archive, interrupted.report.id)).results[0].disposition, 'inconclusive');
  assert.equal((await review(archive, short.report.id)).traces[0].bytes, 64);
  await assert.rejects(compareReports(archive, short.report.id, recovered.report.id), /capture limits differ/);
  const change = await compareReports(archive, interrupted.report.id, recovered.report.id);
  assert.equal(change.cases[0].transition, 'cleared');
  assert.equal(change.cases[0].before.termination, 'guest-error');
  assert.equal(change.cases[0].after.termination, 'complete');
});

test('concurrent identical requests publish one complete directory and leave no visible staging', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const request = { archive, suitePath: await singleCase(root), referencePath, candidatePath };
  const [first, second] = await Promise.all([assess(request), assess(request)]);
  assert.deepEqual([first.outcome, second.outcome].sort(), ['created', 'reused']);
  assert.deepEqual(first.report, second.report);
  assert.deepEqual(await readdir(archive.root), [first.report.id]);
  const verification = await review(archive, first.report.id);
  assert.equal(verification.status, 'verified');
  assert.equal(verification.traces.length, 2);
  const names = (await readdir(archive.path(first.report.id))).sort();
  assert.deepEqual(names, [
    '001-candidate.trace', '001-reference.trace', 'candidate.elf', 'manifest.json', 'reference.elf', 'report.json',
  ]);
});

test('evidence reads tolerate an abandoned staging directory and detect trace tampering on replay', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const request = { archive, suitePath: await singleCase(root), referencePath, candidatePath };
  await mkdir(join(archive.root, '.pending-power-loss'), { recursive: true });
  await writeFile(join(archive.root, '.pending-power-loss', 'report.json'), 'partial');
  assert.deepEqual(await archive.list(), []);
  const result = await assess(request);
  const id = result.report.id;
  const file = join(archive.path(id), '001-candidate.trace');
  const raw = await readFile(file);
  const changed = Buffer.from(raw);
  changed[0] ^= 1;
  await writeFile(file, changed);
  assert.equal((await archive.read(id)).summary.decision, 'blocked');
  await assert.rejects(review(archive, id), /capture checksum mismatch/);
  await assert.rejects(assess(request), /capture checksum mismatch/);
  await writeFile(file, raw);
  assert.equal((await review(archive, id)).status, 'verified');
  await appendFile(join(archive.path(id), 'reference.elf'), 'replaced');
  await assert.rejects(review(archive, id), /cannot read evidence|controller checksum mismatch/);
});

test('HTTP reviewers can distinguish published decisions, invalid queries and integrity failures', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const request = { archive, suitePath: await singleCase(root), referencePath, candidatePath };
  const { report } = await assess(request);
  const server = evidenceServer(archive);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  const index = await fetch(url + '/reports?limit=1');
  assert.equal(index.status, 200);
  assert.equal((await index.json()).reports[0].id, report.id);
  const details = await fetch(url + '/reports/' + report.id);
  assert.equal(details.status, 200);
  const body = await details.json();
  assert.equal(body.summary.decision, 'blocked');
  assert.equal(body.cases[0].candidate.observedRoute, 'optical');
  assert.ok(body.cases[0].candidate.buildPath.includes('uncertain'));
  assert.equal((await fetch(url + '/reports/' + report.id + '/verify')).status, 200);
  assert.equal((await fetch(url + '/reports/' + '0'.repeat(64))).status, 404);
  assert.equal((await fetch(url + '/reports?limit=1&limit=2')).status, 400);
  assert.equal((await fetch(url + '/reports?limit=101')).status, 400);
  assert.equal((await fetch(url + '/reports', { method: 'POST' })).status, 405);
  await appendFile(join(archive.path(report.id), 'report.json'), ' ');
  const damaged = await fetch(url + '/reports/' + report.id);
  assert.equal(damaged.status, 409);
  assert.deepEqual(await damaged.json(), { error: 'evidence-integrity' });
});

test('bad case input or cancellation cannot publish an apparently conclusive report', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const path = await singleCase(root);
  const invalidPath = join(root, 'invalid.json');
  const invalid = JSON.parse(await readFile(path, 'utf8'));
  invalid.cases[0].reading.reflectance = 1001;
  await writeFile(invalidPath, JSON.stringify(invalid));
  const request = { archive, suitePath: path, referencePath, candidatePath };
  await assert.rejects(assess({ ...request, suitePath: invalidPath }), /reading.reflectance/);
  const controller = new AbortController();
  controller.abort(new Error('operator cancelled'));
  await assert.rejects(assess({ ...request, signal: controller.signal }), /operator cancelled/);
  assert.deepEqual(await archive.list(), []);
  const completed = await assess(request);
  assert.equal(completed.report.summary.decision, 'blocked');
  assert.deepEqual(await readdir(archive.root), [completed.report.id]);
});


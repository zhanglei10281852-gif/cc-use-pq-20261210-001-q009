import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Archive } from '../src/evidence/archive.mjs';
import { assess } from '../src/release/assess.mjs';
import { processCorrection } from '../src/release/correct-case.mjs';
import { normalizeCorrectionRequest, applyCorrection, correctionKey } from '../src/contract/correction.mjs';
import { evidenceServer } from '../src/http/evidence.mjs';

const suitePath = 'fixtures/case-009.json';
const referencePath = 'build/reference.elf';
const candidatePath = 'build/rollout.elf';
const confirmedRequestPath = 'fixtures/case-009-correction.json';
const unconfirmedRequestPath = 'fixtures/case-009-correction-unconfirmed.json';

async function workspace(t) {
  const path = await mkdtemp(join(tmpdir(), 'sortline-correction-test-'));
  t.after(() => rm(path, { force: true, recursive: true }));
  return path;
}

async function loadRequest(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function signed(archive) {
  const result = await assess({ archive, suitePath, referencePath, candidatePath });
  return result.report;
}

test('a correction answers both the input effect and the component effect without retitling either', async (t) => {
  const archive = new Archive(join(await workspace(t), 'evidence'));
  const report = await signed(archive);
  const request = await loadRequest(confirmedRequestPath);
  const { record, outcome } = await processCorrection({
    archive, originalReportId: report.id, request, referencePath, candidatePath,
  });
  assert.equal(outcome, 'created');

  // The new record traces both readings and the two linked evidence reports.
  assert.equal(record.originalReportId, report.id);
  assert.notEqual(record.correctedReportId, report.id);
  assert.equal(record.readings.original.millivolts, 1499);
  assert.equal(record.readings.corrected.millivolts, 1500);
  assert.deepEqual(
    { ...record.readings.original, millivolts: 1500 },
    record.readings.corrected,
  );

  // Difference one: same build, optical -> battery after the corrected input.
  const correctionEffect = record.comparisons.correctionEffect;
  assert.equal(correctionEffect.status, 'established');
  assert.deepEqual(correctionEffect.builds.map(({ before, after }) => [before.route, after.route]),
    [['optical', 'battery'], ['optical', 'battery']]);
  for (const build of correctionEffect.builds) {
    assert.ok(build.changes.includes('route'));
    assert.equal(build.before.termination, 'complete');
    assert.equal(build.after.termination, 'complete');
  }

  // Difference two: same corrected input, reference vs candidate stay aligned.
  const componentEffect = record.comparisons.componentEffect;
  assert.equal(componentEffect.status, 'established');
  assert.deepEqual(componentEffect.pendingReasons, []);
  assert.equal(componentEffect.reference.route, 'battery');
  assert.equal(componentEffect.candidate.route, 'battery');
  assert.equal(componentEffect.pathChanged, false);
  assert.equal(componentEffect.disposition, 'approved');

  // The corrected report is independently reviewable and the original survives.
  const corrected = await archive.read(record.correctedReportId);
  assert.equal(corrected.suite.cases[0].reading.millivolts, 1500);
  const stillSigned = await archive.read(report.id);
  assert.equal(stillSigned.suite.cases[0].reading.millivolts, 1499);
  assert.equal(stillSigned.summary.decision, report.summary.decision);
});

test('an unproven unit source leaves the correction comparison pending rather than asserting it', async (t) => {
  const archive = new Archive(join(await workspace(t), 'evidence'));
  const report = await signed(archive);
  const request = await loadRequest(unconfirmedRequestPath);
  const { record } = await processCorrection({
    archive, originalReportId: report.id, request, referencePath, candidatePath,
  });
  assert.equal(record.comparisons.correctionEffect.status, 'pending');
  assert.deepEqual(record.comparisons.correctionEffect.pendingReasons, ['unit-source-unconfirmed']);
  // The component comparison under the shared input can still be established.
  assert.equal(record.comparisons.componentEffect.status, 'established');
});

test('a correction cannot silently swap another intake channel or a component', async (t) => {
  const archive = new Archive(join(await workspace(t), 'evidence'));
  const report = await signed(archive);
  const base = await loadRequest(confirmedRequestPath);

  const swappedGrams = structuredClone(base);
  swappedGrams.confirmed.grams = 9999;
  await assert.rejects(processCorrection({
    archive, originalReportId: report.id, request: swappedGrams, referencePath, candidatePath,
  }), /only restate the confirmed millivolts channel/);

  const swappedReflectance = structuredClone(base);
  swappedReflectance.confirmed.reflectance = 999;
  await assert.rejects(processCorrection({
    archive, originalReportId: report.id, request: swappedReflectance, referencePath, candidatePath,
  }), /only restate the confirmed millivolts channel/);

  // A different component cannot be laundered through a correction.
  await assert.rejects(processCorrection({
    archive, originalReportId: report.id, request: base,
    referencePath: candidatePath, candidatePath,
  }), /cannot swap components/);

  // The candidate under test must be the same one bound to the signed report.
  await assert.rejects(processCorrection({
    archive, originalReportId: report.id, request: base,
    referencePath, candidatePath: referencePath,
  }), /candidate ELF does not match the signed report/);

  // Unsupported units and unknown cases are rejected before capture.
  const volts = structuredClone(base);
  volts.unit = 'volts';
  assert.throws(() => normalizeCorrectionRequest(volts), /only a confirmed millivolts reading/);
  const unknownCase = structuredClone(base);
  unknownCase.caseId = 'does-not-exist';
  await assert.rejects(processCorrection({
    archive, originalReportId: report.id, request: unknownCase, referencePath, candidatePath,
  }), /not part of the signed report/);

  // Nothing was published by the rejected requests.
  assert.deepEqual(await archive.listCorrections(), []);
});

test('repeated identical corrections are idempotent but distinct readings get distinct records', async (t) => {
  const archive = new Archive(join(await workspace(t), 'evidence'));
  const report = await signed(archive);
  const request = await loadRequest(confirmedRequestPath);
  const first = await processCorrection({
    archive, originalReportId: report.id, request, referencePath, candidatePath,
  });
  const second = await processCorrection({
    archive, originalReportId: report.id, request, referencePath, candidatePath,
  });
  assert.equal(second.outcome, 'reused');
  assert.equal(second.record.id, first.record.id);

  const different = structuredClone(request);
  different.confirmed.millivolts = 1501;
  const third = await processCorrection({
    archive, originalReportId: report.id, request: different, referencePath, candidatePath,
  });
  assert.notEqual(third.record.id, first.record.id);
  assert.equal((await archive.listCorrections()).length, 2);
});

test('capture limits supplied to a correction carry through to the new evidence report', async (t) => {
  const archive = new Archive(join(await workspace(t), 'evidence'));
  // Sign the original report under a deliberately small trace cap.
  const report = (await assess({
    archive, suitePath, referencePath, candidatePath, limits: { traceBytes: 4096 },
  })).report;
  const request = await loadRequest(confirmedRequestPath);
  const { record } = await processCorrection({
    archive, originalReportId: report.id, request, referencePath, candidatePath,
    limits: { traceBytes: 4096 },
  });
  const corrected = await archive.read(record.correctedReportId);
  assert.equal(corrected.limits.traceBytes, 4096);
  // The shared cap means the component comparison cannot blame capture limits.
  const reasons = record.comparisons.componentEffect.pendingReasons;
  assert.ok(!reasons.includes('capture-limits-differ'));
});

test('the corrected suite changes only the target case and re-derives its expectation from the reference', async () => {
  const suite = JSON.parse(await readFile(suitePath, 'utf8'));
  const request = normalizeCorrectionRequest(await loadRequest(confirmedRequestPath));
  const { suite: corrected, index } = applyCorrection(suite, request, { route: 'battery', phase: 'valid' });
  assert.equal(index, 0);
  assert.equal(corrected.cases[0].reading.millivolts, 1500);
  assert.equal(corrected.cases[0].expect.route, 'battery');
  // The untouched second case keeps its signed reading and expectation.
  assert.deepEqual(corrected.cases[1].reading, suite.cases[1].reading);
  assert.deepEqual(corrected.cases[1].expect, suite.cases[1].expect);
  assert.notEqual(corrected.id, suite.id);

  // The key binds the full confirmed reading, so a swapped channel cannot collide.
  const swapped = structuredClone(request);
  swapped.confirmed.grams = 1;
  assert.notEqual(
    correctionKey({ originalReportId: 'a'.repeat(64), request }),
    correctionKey({ originalReportId: 'a'.repeat(64), request: swapped }),
  );
});

test('correction records are queryable over HTTP while the original reports endpoint is unchanged', async (t) => {
  const archive = new Archive(join(await workspace(t), 'evidence'));
  const report = await signed(archive);
  const { record } = await processCorrection({
    archive, originalReportId: report.id,
    request: await loadRequest(confirmedRequestPath), referencePath, candidatePath,
  });
  const server = evidenceServer(archive);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;

  const list = await (await fetch(url + '/corrections')).json();
  assert.equal(list.corrections.length, 1);
  const detail = await (await fetch(url + '/corrections/' + record.id)).json();
  assert.equal(detail.caseId, '009a-voltage-unit');
  assert.equal(detail.comparisons.correctionEffect.status, 'established');

  // The existing reports surface still answers for the original signed record.
  const original = await (await fetch(url + '/reports/' + report.id)).json();
  assert.equal(original.id, report.id);
  assert.equal(original.suite, 'case-009-signed');
  assert.equal((await fetch(url + '/corrections/' + '0'.repeat(64))).status, 404);
});

test('correction request normalization rejects out-of-contract documents before capture', async () => {
  const base = normalizeCorrectionRequest(await loadRequest(confirmedRequestPath));
  assert.equal(base.unit, 'millivolts');
  assert.equal(base.confirmed.millivolts, 1500);

  const reject = (mutation, matcher) => {
    const raw = structuredClone(base);
    mutation(raw);
    assert.throws(() => normalizeCorrectionRequest(raw), matcher);
  };
  reject((raw) => { raw.schema = 2; }, /expected schema 1/);
  reject((raw) => { raw.unit = 'volts'; }, /only a confirmed millivolts reading/);
  reject((raw) => { raw.field = 'grams'; }, /only the millivolts channel/);
  reject((raw) => { raw.confirmed.millivolts = 60001; }, /expected an integer/);
  reject((raw) => { raw.confirmed.readable = 1; }, /expected a boolean/);
  reject((raw) => { raw.provenance.unitSourceConfirmed = 'yes'; }, /expected a boolean/);
  reject((raw) => { raw.caseId = 'bad id!'; }, /identifier/);
  const unknownField = structuredClone(base);
  unknownField.extra = 1;
  assert.throws(() => normalizeCorrectionRequest(unknownField), /unknown field/);
});

test('an unverified reference probe keeps the derived expectation from inventing a rule', async (t) => {
  const archive = new Archive(join(await workspace(t), 'evidence'));
  const suite = JSON.parse(await readFile(suitePath, 'utf8'));
  const request = normalizeCorrectionRequest(await loadRequest(confirmedRequestPath));
  // No usable observed route: the signed expectation must be retained, not replaced.
  const { suite: corrected } = applyCorrection(suite, request, { route: null, phase: null });
  assert.deepEqual(corrected.cases[0].expect, suite.cases[0].expect);
  // And a malformed request document is rejected.
  const bad = join(await workspace(t), 'bad.json');
  await writeFile(bad, '{not json');
  await assert.rejects(loadRequest(bad), { name: 'SyntaxError' });
});

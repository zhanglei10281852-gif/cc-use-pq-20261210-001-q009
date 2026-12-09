import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeCycle } from '../src/trace/cycle.mjs';
import { compareCase, evidenceKey, makeReport } from '../src/release/decision.mjs';
import { limits } from '../src/capture/qemu.mjs';
import { loadElf } from '../src/elf/controller.mjs';
import { loadSuite, suiteDigest } from '../src/contract/suite.mjs';

const { description } = await loadElf('build/reference.elf');
const scenario = (await loadSuite('fixtures/intake.json')).cases[1];
const byEvent = new Map(description.probes.map((probe) => [probe.event, probe]));
const golden = ['begin', 'valid', 'optical', 'commit', 'end'];

function frame(pc, thread = 0, host = '7f7700012345') {
  return 'Trace ' + thread + ': 0x' + host + ' [0000000000000000/' + pc + '/1040c0b3/00000201] symbol\n';
}

function events(list, stdout = 'optical\n', termination = 'complete', exitCode = 0) {
  return {
    stdout,
    exitCode,
    signal: null,
    termination,
    trace: Buffer.from(list.map((event) => frame(byEvent.get(event).pc)).join('')),
  };
}

test('trace reconstruction trusts guest PCs and excludes startup instructions from cycle accounting', () => {
  const capture = events(golden);
  const outsider = '0000000000600000';
  capture.trace = Buffer.concat([
    Buffer.from(frame(outsider) + frame(outsider)),
    capture.trace,
    Buffer.from(frame(outsider)),
  ]);
  const result = analyzeCycle(description, capture);
  assert.equal(result.state, 'verified');
  assert.deepEqual(result.path, golden);
  assert.equal(result.instructionCount, 8);
  assert.equal(result.cycleInstructionCount, 5);
  assert.equal(result.cues[0].line, 3);
  assert.equal(result.cues[0].symbol, 'cycle_begin');
  assert.equal(result.cues[0].pc, byEvent.get('begin').pc);
  assert.equal(result.route, 'optical');
  assert.equal(result.output, 'optical');
  assert.equal(result.closed, true);
  assert.equal(result.committed, true);
});

test('changing the host address alone cannot change an attributed controller event', () => {
  const original = events(golden);
  const changed = { ...original, trace: Buffer.from(original.trace.toString().replaceAll('7f7700012345', '1234')) };
  assert.deepEqual(analyzeCycle(description, original), analyzeCycle(description, changed));
  const noOwnership = { ...original, trace: Buffer.from(frame('0000000000600010', 0, byEvent.get('begin').pc)) };
  const result = analyzeCycle(description, noOwnership);
  assert.deepEqual(result.path, []);
  assert.equal(result.phase, null);
  assert.equal(result.state, 'insufficient');
});

test('re-entry and phase disagreement cannot masquerade as a valid single-cycle trace', () => {
  const baseline = events(['begin', 'valid', 'uncertain', 'optical', 'commit', 'end']);
  const parsed = analyzeCycle(description, baseline);
  assert.equal(parsed.state, 'insufficient');
  assert.equal(parsed.phase, 'valid');
  assert.equal(parsed.route, 'optical');
  assert.equal(parsed.issueCounts['out-of-sequence'], 1);
  assert.deepEqual(parsed.issues[0], { code: 'out-of-sequence', line: 3, detail: 'route' });
  const duplicates = analyzeCycle(description, events([...golden, ...golden]));
  assert.equal(duplicates.issueCounts['out-of-sequence'], 5);
  assert.equal(duplicates.committed, true);
  assert.equal(duplicates.state, 'insufficient');
});

test('multi-thread traces and a tail fragment keep earlier probes but cannot pass', () => {
  const capture = events(golden);
  const text = capture.trace.toString().replace('Trace 0:', 'Trace 1:').trimEnd();
  const result = analyzeCycle(description, { ...capture, trace: Buffer.from(text) });
  assert.equal(result.state, 'insufficient');
  assert.equal(result.issueCounts['multiple-threads'], 3);
  assert.equal(result.issueCounts['incomplete-trace-line'], 1);
  assert.equal(result.issueCounts['cycle-incomplete'], 1);
  assert.equal(result.committed, true);
  assert.equal(result.closed, false);
});

test('output conflict differs from missing stdout and neither authorizes release', () => {
  const valid = analyzeCycle(description, events(golden));
  const contradictory = analyzeCycle(description, events(golden, 'mixed\n'));
  assert.equal(contradictory.route, 'optical');
  assert.equal(contradictory.output, 'mixed');
  assert.equal(contradictory.issueCounts['route-output-conflict'], 1);
  assert.equal(compareCase(scenario, valid, contradictory).decision, 'inconclusive');
  const missing = analyzeCycle(description, events(golden, ''));
  assert.equal(missing.issueCounts['invalid-controller-output'], 1);
  assert.equal(missing.output, null);
  assert.ok(!Object.hasOwn(missing.issueCounts, 'route-output-conflict'));
});

test('guest error after a route preserves the observed lane and its uncertainty', () => {
  const interrupted = analyzeCycle(description,
    events(['begin', 'valid', 'optical'], '', 'guest-error', 71));
  assert.equal(interrupted.route, 'optical');
  assert.equal(interrupted.phase, 'valid');
  assert.equal(interrupted.committed, false);
  assert.equal(interrupted.closed, false);
  assert.equal(interrupted.issueCounts['incomplete-execution'], 1);
  assert.equal(interrupted.issues.find(({ code }) => code === 'cycle-incomplete').detail, 'commit');
  const valid = analyzeCycle(description, events(golden));
  const compared = compareCase(scenario, valid, interrupted);
  assert.equal(compared.pathChanged, null);
  assert.equal(compared.decision, 'inconclusive');
  assert.deepEqual(compared.reasons.map(({ code }) => code), ['unverified-observation']);
});

test('a full optical route can still fail because the candidate entered the uncertainty branch', () => {
  const reference = analyzeCycle(description, events(golden));
  const candidate = analyzeCycle(description, events(['begin', 'uncertain', 'optical', 'commit', 'end']));
  assert.equal(candidate.state, 'verified');
  assert.equal(candidate.output, reference.output);
  const compared = compareCase(scenario, reference, candidate);
  assert.equal(compared.decision, 'blocked');
  assert.equal(compared.pathChanged, true);
  assert.deepEqual(compared.reasons.map(({ code }) => code), ['phase', 'path-changed']);
  const lessStrict = { ...scenario, expect: { ...scenario.expect, requireSamePath: false } };
  assert.deepEqual(compareCase(lessStrict, reference, candidate).reasons.map(({ code }) => code), ['phase']);
  assert.equal(compareCase(lessStrict, reference, candidate).decision, 'blocked');
});

test('reference mismatch and candidate mismatch have distinct dispositions', () => {
  const valid = analyzeCycle(description, events(golden));
  const mixed = analyzeCycle(description, events(['begin', 'valid', 'mixed', 'commit', 'end'], 'mixed\n'));
  const referenceWrong = compareCase(scenario, mixed, valid);
  assert.equal(referenceWrong.decision, 'inconclusive');
  assert.deepEqual(referenceWrong.reasons.map(({ side }) => side), ['reference', 'comparison']);
  assert.equal(compareCase(scenario, valid, mixed).decision, 'blocked');
  assert.equal(compareCase(scenario, mixed, mixed).decision, 'blocked');
  assert.equal(compareCase(scenario, valid, valid).decision, 'approved');
});

test('excessive unexpected lines preserve bounded examples and a full count', () => {
  const capture = events(golden);
  capture.trace = Buffer.concat([capture.trace, Buffer.from('warning\n'.repeat(100))]);
  const result = analyzeCycle(description, capture);
  assert.equal(result.state, 'insufficient');
  assert.equal(result.unknownLines, 100);
  assert.equal(result.issueCounts['unexpected-trace-line'], 100);
  assert.equal(result.issues.length, 16);
  assert.equal(result.cues.length, 5);
});

test('report identity binds capture limits, binary roles, inputs and emulator version', async () => {
  const suite = await loadSuite('fixtures/intake.json');
  const candidate = (await loadElf('build/rollout.elf')).description;
  const plan = {
    suite,
    suiteHash: suiteDigest(suite),
    reference: description,
    candidate,
    emulator: 'qemu sample',
    limits: limits(),
  };
  const id = evidenceKey(plan);
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.notEqual(id, evidenceKey({ ...plan, limits: limits({ traceBytes: 64 }) }));
  assert.notEqual(id, evidenceKey({ ...plan, emulator: 'other emulator' }));
  assert.notEqual(id, evidenceKey({ ...plan, candidate: description, reference: candidate }));
  const reference = analyzeCycle(description, events(golden));
  const item = { ...compareCase(scenario, reference, reference), candidate: { analysis: reference } };
  const report = makeReport({ ...plan, id }, [item], '2026-01-01T00:00:00.000Z');
  assert.equal(report.summary.decision, 'approved');
  assert.deepEqual(report.summary.observedRoutes, { optical: 1 });
});


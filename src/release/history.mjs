import { ArchiveError } from '../evidence/archive.mjs';
import { review } from '../evidence/review.mjs';

function equality(before, after) {
  return JSON.stringify(before) === JSON.stringify(after);
}

function comparable(condition, reason) {
  if (!condition) throw new ArchiveError('incomparable', reason);
}

function labIdentity(report) {
  return {
    reference: report.controllers.reference.sha256,
    suite: report.suiteHash,
    emulator: report.emulator,
    limits: report.limits,
  };
}

function assessConditions(previous, current) {
  const before = labIdentity(previous);
  const after = labIdentity(current);
  comparable(before.reference === after.reference, 'reference ELF differs');
  comparable(before.suite === after.suite, 'input suite or acceptance rules differ');
  comparable(before.emulator === after.emulator, 'QEMU versions differ');
  comparable(equality(before.limits, after.limits), 'capture limits differ');
}

function executionFacts(item) {
  return {
    stage: item.analysis.phase,
    route: item.analysis.route,
    path: item.analysis.path,
    state: item.analysis.state,
    termination: item.capture.termination,
    cycleInstructions: item.analysis.cycleInstructionCount,
  };
}

function classify(before, after) {
  if (before === after) return 'same';
  if (after === 'approved') return 'cleared';
  if (before === 'approved') return 'new-concern';
  if (after === 'blocked') return 'now-confirmed';
  return 'now-unverified';
}

function assessCase(previous, current) {
  comparable(previous.id === current.id, 'case order differs');
  comparable(equality(executionFacts(previous.reference), executionFacts(current.reference)),
    'reference execution varied for ' + previous.id);
  comparable(previous.reference.analysis.state === 'verified',
    'reference evidence is insufficient for ' + previous.id);
  const before = executionFacts(previous.candidate);
  const after = executionFacts(current.candidate);
  const changes = [];
  for (const property of Object.keys(before)) {
    if (!equality(before[property], after[property])) changes.push(property);
  }
  const transition = classify(previous.decision, current.decision);
  return {
    id: previous.id,
    transition,
    from: previous.decision,
    to: current.decision,
    before,
    after,
    changes,
  };
}

export async function compareReports(archive, beforeId, afterId) {
  const [before, after] = await Promise.all([archive.read(beforeId), archive.read(afterId)]);
  assessConditions(before, after);
  await review(archive, beforeId);
  if (beforeId !== afterId) await review(archive, afterId);
  const cases = before.cases.map((previous, index) => assessCase(previous, after.cases[index]));
  const counts = {
    same: 0,
    cleared: 0,
    'new-concern': 0,
    'now-confirmed': 0,
    'now-unverified': 0,
  };
  for (const item of cases) counts[item.transition] += 1;
  return {
    before: { id: before.id, candidate: before.controllers.candidate.buildId, decision: before.summary.decision },
    after: { id: after.id, candidate: after.controllers.candidate.buildId, decision: after.summary.decision },
    suite: before.suite.id,
    counts,
    cases,
  };
}


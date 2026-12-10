import { captureController, captureRecord, withControllers } from '../capture/qemu.mjs';
import { analyzeCycle } from '../trace/cycle.mjs';
import { compareCase } from './decision.mjs';

function executionFacts(side) {
  return {
    state: side.analysis.state,
    phase: side.analysis.phase,
    route: side.analysis.route,
    path: side.analysis.path,
    termination: side.capture.termination,
    stdout: side.capture.stdout,
    cycleInstructions: side.analysis.cycleInstructionCount,
  };
}

function changedProperties(before, after) {
  const changes = [];
  for (const property of Object.keys(before)) {
    if (JSON.stringify(before[property]) !== JSON.stringify(after[property])) changes.push(property);
  }
  return changes;
}

function verified(side) {
  return Boolean(side && side.analysis.state === 'verified' && side.capture.termination === 'complete');
}

/*
 * Difference one: the same build, before vs after the corrected reading.
 * This isolates the effect of the input-unit correction from any change of
 * component. It stays pending unless both executions are verified cycles.
 */
function correctionEffect(report, correctedReport, caseIndex, request) {
  const beforeCase = report.cases[caseIndex];
  const afterCase = correctedReport.cases[caseIndex];
  const pendingReasons = [];
  if (!request.provenance.unitSourceConfirmed) {
    pendingReasons.push('unit-source-unconfirmed');
  }
  for (const [label, item] of [['before', beforeCase], ['after', afterCase]]) {
    for (const role of ['reference', 'candidate']) {
      if (!verified(item[role])) pendingReasons.push(label + '-' + role + '-unverified');
    }
  }
  const rows = ['reference', 'candidate'].map((role) => {
    const before = executionFacts(beforeCase[role]);
    const after = executionFacts(afterCase[role]);
    return {
      build: report.controllers[role].buildId,
      role,
      before,
      after,
      changes: changedProperties(before, after),
    };
  });
  return {
    kind: 'correction-effect',
    caseId: request.caseId,
    status: pendingReasons.length > 0 ? 'pending' : 'established',
    pendingReasons: [...new Set(pendingReasons)],
    builds: rows,
  };
}

/*
 * Difference two: reference vs candidate under the identical corrected input.
 * A fair comparison needs the two sides to have run the very same corrected
 * reading on the same emulator with the same capture limits, and both cycles
 * to be verified. The acceptance suite id changes because the expectation is
 * re-derived, so fairness is established from the actual reading plus the
 * runtime identity — not the whole-suite hash. Otherwise the row stays pending
 * instead of being reported as a regression.
 */
function componentEffect(correctedReport, originalReading, caseIndex, request, runtimeIdentity) {
  const item = correctedReport.cases[caseIndex];
  const pendingReasons = [];
  const correctedReading = correctedReport.suite.cases[caseIndex].reading;
  const sameEmulator = correctedReport.emulator === runtimeIdentity.emulator;
  const sameLimits = JSON.stringify(correctedReport.limits) === JSON.stringify(runtimeIdentity.limits);
  const requestedReading = { ...originalReading, millivolts: request.confirmed.millivolts };
  const inputMatchesRequest = JSON.stringify(correctedReading) === JSON.stringify(requestedReading);
  if (!sameEmulator) pendingReasons.push('emulator-differs');
  if (!sameLimits) pendingReasons.push('capture-limits-differ');
  if (!inputMatchesRequest) pendingReasons.push('corrected-input-mismatch');
  if (!verified(item.reference)) pendingReasons.push('reference-unverified');
  if (!verified(item.candidate)) pendingReasons.push('candidate-unverified');
  const reference = executionFacts(item.reference);
  const candidate = executionFacts(item.candidate);
  const comparison = compareCase(correctedReport.suite.cases[caseIndex],
    item.reference.analysis, item.candidate.analysis);
  return {
    kind: 'component-effect',
    caseId: request.caseId,
    status: pendingReasons.length > 0 ? 'pending' : 'established',
    pendingReasons: [...new Set(pendingReasons)],
    sharedReading: correctedReading,
    reference,
    candidate,
    changes: changedProperties(reference, candidate),
    pathChanged: comparison.pathChanged,
    disposition: comparison.decision,
    reasons: comparison.reasons,
  };
}

/* Run the reference controller once on the corrected reading to derive what
   the reference actually does. The result seeds the new suite expectation. */
export async function probeReference(binaries, controllerDescription, reading, plan) {
  return withControllers(binaries, async (paths, cwd) => {
    const captured = await captureController(paths.reference, reading, {
      cwd, limits: plan.limits,
    });
    const analysis = analyzeCycle(controllerDescription, captured);
    return {
      capture: captureRecord(captured, plan.emulator),
      analysis,
    };
  });
}

export function buildCorrectionComparisons(report, correctedReport, caseIndex, request) {
  const runtimeIdentity = {
    emulator: report.emulator,
    limits: report.limits,
  };
  const originalReading = report.suite.cases[caseIndex].reading;
  return {
    correctionEffect: correctionEffect(report, correctedReport, caseIndex, request),
    componentEffect: componentEffect(correctedReport, originalReading, caseIndex, request, runtimeIdentity),
  };
}

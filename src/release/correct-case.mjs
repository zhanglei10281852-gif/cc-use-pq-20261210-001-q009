import { loadSuite } from '../contract/suite.mjs';
import {
  applyCorrection,
  correctionKey,
  normalizeCorrectionRequest,
} from '../contract/correction.mjs';
import { loadElf } from '../elf/controller.mjs';
import { inspectEmulator, limits as normalizeLimits } from '../capture/qemu.mjs';
import { assess } from './assess.mjs';
import { buildCorrectionComparisons, probeReference } from './correction.mjs';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

async function writeTemporarySuite(suite) {
  const directory = await mkdtemp(join(tmpdir(), 'sortline-correction-'));
  const path = join(directory, 'corrected-suite.json');
  await writeFile(path, JSON.stringify(suite));
  return { directory, path };
}

function assertScopeLimitedToVoltage(signedReading, confirmed) {
  for (const name of ['grams', 'reflectance', 'readable']) {
    if (confirmed[name] !== signedReading[name]) {
      throw new Error('correction.confirmed.' + name +
        ': a correction may only restate the confirmed millivolts channel');
    }
  }
}

export async function processCorrection({
  archive,
  originalReportId,
  request,
  referencePath,
  candidatePath,
  limits,
  signal,
}) {
  const normalized = normalizeCorrectionRequest(request);
  const originalReport = await archive.read(originalReportId);
  if (normalized.basis && normalized.basis.reportId !== originalReportId) {
    throw new Error('correction.basis.reportId: does not match the signed report being corrected');
  }
  if (normalized.basis && normalized.basis.suiteId !== originalReport.suite.id) {
    throw new Error('correction.basis.suiteId: does not match the signed suite');
  }
  const caseIndex = originalReport.suite.cases.findIndex((item) => item.id === normalized.caseId);
  if (caseIndex === -1) throw new Error('correction.caseId: case is not part of the signed report');

  /* Validate the correction scope before any reuse lookup: only the confirmed
     millivolts channel may differ from the signed reading, so a request that
     restates another intake channel is rejected rather than silently applied. */
  const signedReading = originalReport.suite.cases[caseIndex].reading;
  assertScopeLimitedToVoltage(signedReading, normalized.confirmed);

  const id = correctionKey({ originalReportId, request: normalized });
  const already = await archive.existingCorrection(id);
  if (already) return { outcome: 'reused', record: already, id };

  const [reference, candidate, emulator] = await Promise.all([
    loadElf(referencePath),
    loadElf(candidatePath),
    inspectEmulator(),
  ]);
  if (reference.description.sha256 !== originalReport.controllers.reference.sha256) {
    throw new Error('reference ELF does not match the signed report; a correction cannot swap components');
  }
  if (candidate.description.sha256 !== originalReport.controllers.candidate.sha256) {
    throw new Error('candidate ELF does not match the signed report; a correction cannot swap components');
  }

  const plan = {
    emulator,
    /* Normalize through the same boundary function as a direct assessment so
       partially specified CLI limits cannot silently fall back to defaults. */
    limits: normalizeLimits(limits ?? originalReport.limits),
  };
  const correctedReading = { ...signedReading, millivolts: normalized.confirmed.millivolts };
  const referenceProbe = await probeReference(
    { reference: reference.bytes }, reference.description, correctedReading, plan);

  const { suite: correctedSuite, index } = applyCorrection(
    originalReport.suite, normalized, referenceProbe.analysis);

  const temporary = await writeTemporarySuite(correctedSuite);
  let corrected;
  try {
    corrected = await assess({
      archive,
      signal,
      suitePath: temporary.path,
      referencePath,
      candidatePath,
      limits: plan.limits,
    });
  } finally {
    await rm(temporary.directory, { recursive: true, force: true });
  }
  const comparisons = buildCorrectionComparisons(
    originalReport, corrected.report, index, normalized);

  const record = {
    schema: 1,
    id,
    createdAt: new Date().toISOString(),
    kind: 'reading-unit-correction',
    originalReportId,
    correctedReportId: corrected.report.id,
    suite: { id: originalReport.suite.id, correctedId: correctedSuite.id },
    controllers: {
      reference: originalReport.controllers.reference.buildId,
      candidate: originalReport.controllers.candidate.buildId,
    },
    request: normalized,
    readings: {
      original: originalReport.suite.cases[caseIndex].reading,
      corrected: correctedReading,
    },
    referenceProbe: {
      route: referenceProbe.analysis.route,
      phase: referenceProbe.analysis.phase,
      state: referenceProbe.analysis.state,
      termination: referenceProbe.capture.termination,
    },
    comparisons,
  };
  const saved = await archive.saveCorrection(id, record);
  return { outcome: saved.outcome, record: saved.record, id };
}

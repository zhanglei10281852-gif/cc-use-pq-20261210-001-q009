import { fields, identifier, integer, object, sha256, stations } from './suite.mjs';

export const correctionSchema = 1;
const readingFields = ['grams', 'millivolts', 'reflectance', 'readable'];
const readingBounds = Object.freeze({
  grams: [0, 50000],
  millivolts: [0, 60000],
  reflectance: [0, 1000],
});

/*
 * A correction request may only restate a single confirmed intake reading and
 * its unit. The supported unit correction is the voltage channel expressed in
 * millivolts; every other field is rejected so a correction cannot be used to
 * swap a different material or quietly change another sensor channel.
 */
export function normalizeCorrectionRequest(raw) {
  object(raw, 'correction');
  fields(raw, ['schema', 'caseId', 'unit', 'field', 'confirmed', 'provenance', 'basis'],
    ['schema', 'caseId', 'unit', 'field', 'confirmed', 'provenance'], 'correction');
  if (raw.schema !== correctionSchema) {
    throw new Error('correction.schema: expected schema ' + correctionSchema);
  }
  const caseId = identifier(raw.caseId, 'correction.caseId');
  if (raw.unit !== 'millivolts') {
    throw new Error('correction.unit: only a confirmed millivolts reading is supported');
  }
  if (raw.field !== 'millivolts') {
    throw new Error('correction.field: only the millivolts channel may be corrected');
  }
  const confirmed = normalizeReading(raw.confirmed, 'correction.confirmed');
  const provenance = normalizeProvenance(raw.provenance);
  const basis = raw.basis === undefined ? null : normalizeBasis(raw.basis);
  return { schema: correctionSchema, caseId, unit: 'millivolts', field: 'millivolts', confirmed, provenance, basis };
}

function normalizeReading(raw, at) {
  object(raw, at);
  fields(raw, readingFields, readingFields, at);
  if (typeof raw.readable !== 'boolean') throw new Error(at + '.readable: expected a boolean');
  const reading = { readable: raw.readable };
  for (const name of ['grams', 'millivolts', 'reflectance']) {
    const [minimum, maximum] = readingBounds[name];
    reading[name] = integer(raw[name], minimum, maximum, at + '.' + name);
  }
  return { grams: reading.grams, millivolts: reading.millivolts, reflectance: reading.reflectance, readable: reading.readable };
}

function normalizeProvenance(raw) {
  const at = 'correction.provenance';
  object(raw, at);
  fields(raw, ['unitSourceConfirmed', 'record', 'note'], ['unitSourceConfirmed'], at);
  if (typeof raw.unitSourceConfirmed !== 'boolean') {
    throw new Error(at + '.unitSourceConfirmed: expected a boolean');
  }
  const record = optionalText(raw.record, at + '.record', 256);
  const note = optionalText(raw.note, at + '.note', 512);
  return { unitSourceConfirmed: raw.unitSourceConfirmed, record, note };
}

function normalizeBasis(raw) {
  const at = 'correction.basis';
  object(raw, at);
  fields(raw, ['reportId', 'suiteId'], ['reportId', 'suiteId'], at);
  return { reportId: digestIdentifier(raw.reportId, at + '.reportId'), suiteId: identifier(raw.suiteId, at + '.suiteId') };
}

function optionalText(value, at, maximum) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum) {
    throw new Error(at + ': expected a non-empty string of at most ' + maximum + ' characters');
  }
  return value;
}

function digestIdentifier(value, at) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(at + ': expected a 64 character hex digest');
  }
  return value;
}

/* Build the corrected suite by restating only the named case's reading. The
   acceptance expectation is re-derived from the reference execution so the new
   report records what the reference actually does with the corrected input. */
export function applyCorrection(suite, request, referenceExpectation) {
  const index = suite.cases.findIndex((item) => item.id === request.caseId);
  if (index === -1) throw new Error('correction.caseId: case is not part of the signed suite');
  const original = suite.cases[index];
  const restated = { ...original.reading, millivolts: request.confirmed.millivolts };
  assertOnlyVoltageChanged(original.reading, request.confirmed, restated);
  const cases = suite.cases.map((item, position) => {
    if (position !== index) return item;
    return {
      id: item.id,
      reading: restated,
      expect: expectationFromReference(referenceExpectation, item.expect),
    };
  });
  return { suite: { schema: suite.schema, id: suite.id + '-corrected-' + request.caseId, cases }, index };
}

function assertOnlyVoltageChanged(originalReading, confirmed, restated) {
  for (const name of ['grams', 'reflectance', 'readable']) {
    if (confirmed[name] !== originalReading[name]) {
      throw new Error('correction.confirmed.' + name +
        ': a correction may only restate the confirmed millivolts channel');
    }
  }
  if (restated.grams !== originalReading.grams ||
      restated.reflectance !== originalReading.reflectance ||
      restated.readable !== originalReading.readable) {
    throw new Error('correction: another intake channel would be changed');
  }
}

function expectationFromReference(observed, fallback) {
  if (!observed || !stations.includes(observed.route) || !observed.phase) {
    /* The reference could not establish a verified expectation; keep the
       signed expectation so the comparison lands in pending rather than
       inventing an acceptance rule. */
    return fallback;
  }
  return { route: observed.route, phase: observed.phase, requireSamePath: fallback.requireSamePath ?? true };
}

export function correctionKey({ originalReportId, request }) {
  /* The full confirmed reading is part of the identity so a request that
     restates a different channel cannot reuse a legitimate correction. */
  const identity = {
    correctionSchema,
    originalReportId,
    caseId: request.caseId,
    confirmed: request.confirmed,
    unit: request.unit,
    provenanceConfirmed: request.provenance.unitSourceConfirmed,
  };
  return sha256(JSON.stringify(identity));
}

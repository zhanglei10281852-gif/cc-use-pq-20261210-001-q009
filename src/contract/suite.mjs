import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

export const stations = Object.freeze(['battery', 'optical', 'mixed', 'review']);
export const phases = Object.freeze(['valid', 'uncertain']);
const maxSuiteBytes = 96 * 1024;
const identifiers = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

export class InputError extends Error {
  constructor(field, reason) {
    super(field + ': ' + reason);
    this.name = 'InputError';
    this.field = field;
  }
}

export function object(value, at) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError(at, 'expected an object');
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new InputError(at, 'expected a plain object');
  }
  return value;
}

export function fields(value, names, required, at) {
  object(value, at);
  for (const key of Object.keys(value)) {
    if (!names.includes(key)) throw new InputError(at + '.' + key, 'unknown field');
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new InputError(at + '.' + key, 'field is required');
  }
}

export function integer(value, minimum, maximum, at) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new InputError(at, 'expected an integer in [' + minimum + ', ' + maximum + ']');
  }
  return value === 0 ? 0 : value;
}

export function identifier(value, at) {
  if (typeof value !== 'string' || !identifiers.test(value)) {
    throw new InputError(at, 'expected a 1–48 character identifier');
  }
  return value;
}

function oneOf(value, options, at) {
  if (!options.includes(value)) {
    throw new InputError(at, 'expected one of ' + options.join(', '));
  }
  return value;
}

function normalizeReading(raw, at) {
  const names = ['grams', 'millivolts', 'reflectance', 'readable'];
  fields(raw, names, names, at);
  if (typeof raw.readable !== 'boolean') {
    throw new InputError(at + '.readable', 'expected a boolean');
  }
  return {
    grams: integer(raw.grams, 0, 50000, at + '.grams'),
    millivolts: integer(raw.millivolts, 0, 60000, at + '.millivolts'),
    reflectance: integer(raw.reflectance, 0, 1000, at + '.reflectance'),
    readable: raw.readable,
  };
}

function normalizeExpectation(raw, at) {
  const names = ['route', 'phase', 'requireSamePath'];
  fields(raw, names, ['route', 'phase'], at);
  if (Object.hasOwn(raw, 'requireSamePath') && typeof raw.requireSamePath !== 'boolean') {
    throw new InputError(at + '.requireSamePath', 'expected a boolean');
  }
  return {
    route: oneOf(raw.route, stations, at + '.route'),
    phase: oneOf(raw.phase, phases, at + '.phase'),
    requireSamePath: raw.requireSamePath ?? true,
  };
}

function normalizeCase(raw, position) {
  const at = 'suite.cases[' + position + ']';
  const names = ['id', 'reading', 'expect'];
  fields(raw, names, names, at);
  return {
    id: identifier(raw.id, at + '.id'),
    reading: normalizeReading(raw.reading, at + '.reading'),
    expect: normalizeExpectation(raw.expect, at + '.expect'),
  };
}

export function normalizeSuite(raw) {
  const names = ['schema', 'id', 'cases'];
  fields(raw, names, names, 'suite');
  if (raw.schema !== 1) throw new InputError('suite.schema', 'expected schema 1');
  const id = identifier(raw.id, 'suite.id');
  if (!Array.isArray(raw.cases) || raw.cases.length < 1 || raw.cases.length > 48) {
    throw new InputError('suite.cases', 'expected 1–48 cases');
  }
  const cases = raw.cases.map(normalizeCase);
  const ids = new Set();
  for (const item of cases) {
    if (ids.has(item.id)) throw new InputError('suite.cases', 'duplicate case ' + item.id);
    ids.add(item.id);
  }
  return { schema: 1, id, cases };
}

export function guestArguments(reading) {
  return [
    String(reading.grams),
    String(reading.millivolts),
    String(reading.reflectance),
    reading.readable ? '1' : '0',
  ];
}

export async function readBounded(path, maximum) {
  const handle = await open(path, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maximum) {
      throw new InputError(String(path), 'expected a regular file of at most ' + maximum + ' bytes');
    }
    const buffer = Buffer.alloc(maximum + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, null);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    if (used > maximum) throw new InputError(String(path), 'file exceeded allowed size while reading');
    return buffer.subarray(0, used);
  } finally {
    await handle.close();
  }
}

export function decodeJson(bytes, at) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return JSON.parse(text);
  } catch {
    throw new InputError(at, 'expected a valid UTF-8 JSON document');
  }
}

export async function loadSuite(path) {
  return normalizeSuite(decodeJson(await readBounded(path, maxSuiteBytes), 'suite'));
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function suiteDigest(suite) {
  return sha256(JSON.stringify(normalizeSuite(suite)));
}


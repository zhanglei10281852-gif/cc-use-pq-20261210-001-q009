import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { inspectElf } from '../elf/controller.mjs';
import { decodeJson, readBounded, sha256, suiteDigest } from '../contract/suite.mjs';
import { decisionSchema, evidenceKey, summarizeCases } from '../release/decision.mjs';

const digestPattern = /^[0-9a-f]{64}$/;
const roles = ['reference', 'candidate'];
const manifestName = 'manifest.json';
const maxManifestBytes = 2 * 1024 * 1024;
const correctionsNamespace = 'corrections';

export class ArchiveError extends Error {
  constructor(code, text) {
    super(text);
    this.name = 'ArchiveError';
    this.code = code;
  }
}

function check(condition, code, message) {
  if (!condition) throw new ArchiveError(code, message);
}

function digestId(value) {
  check(typeof value === 'string' && digestPattern.test(value), 'invalid-id', 'invalid evidence ID');
  return value;
}

function rowName(number, role) {
  return String(number + 1).padStart(3, '0') + '-' + role + '.trace';
}

async function syncWrite(path, bytes) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function syncDirectory(path) {
  const directory = await open(path, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function readJson(path) {
  return decodeJson(await readBounded(path, maxManifestBytes), 'manifest');
}

function checkReport(report, id) {
  check(report?.schema === decisionSchema && report.id === id, 'integrity', 'report identity mismatch');
  check(Array.isArray(report.cases) && report.cases.length > 0 && report.cases.length <= 48,
    'integrity', 'invalid case count');
  check(report.suiteHash === suiteDigest(report.suite), 'integrity', 'suite hash mismatch');
  const { reference, candidate } = report.controllers;
  const expectedId = evidenceKey({
    suiteHash: report.suiteHash, reference, candidate, emulator: report.emulator, limits: report.limits,
  });
  check(id === expectedId, 'integrity', 'evidence key mismatch');
  check(report.cases.length === report.suite.cases.length, 'integrity', 'case count mismatch');
  check(JSON.stringify(summarizeCases(report.cases)) === JSON.stringify(report.summary),
    'integrity', 'summary mismatch');
}

async function hashFile(path, cap) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    bytes += chunk.length;
    check(bytes <= cap, 'integrity', 'trace exceeds recorded file boundary');
    hash.update(chunk);
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function verifyControllers(directory, report) {
  const controllers = [];
  for (const role of roles) {
    const description = report.controllers[role];
    check(Number.isSafeInteger(description.length) && description.length > 0 &&
      description.length <= 8 * 1024 * 1024, 'integrity', 'invalid controller size');
    const name = role + '.elf';
    const bytes = await readBounded(join(directory, name), description.length);
    check(bytes.length === description.length && sha256(bytes) === description.sha256,
      'integrity', 'controller checksum mismatch: ' + name);
    const observed = inspectElf(bytes);
    check(JSON.stringify(observed) === JSON.stringify(description),
      'integrity', 'controller map mismatch: ' + name);
    controllers.push({ role, name, length: bytes.length, sha256: observed.sha256 });
  }
  return controllers;
}

async function verifyTraces(directory, report) {
  const checked = [];
  for (const [i, item] of report.cases.entries()) {
    check(item.id === report.suite.cases[i].id, 'integrity', 'case order mismatch');
    for (const role of roles) {
      const stored = item[role];
      const name = rowName(i, role);
      const { bytes, sha256: digest } = await hashFile(join(directory, name), report.limits.traceBytes);
      check(stored.traceFile === name && stored.capture.traceBytes === bytes &&
        stored.capture.traceSha256 === digest, 'integrity', 'capture checksum mismatch: ' + name);
      checked.push({ name, bytes, sha256: digest });
    }
  }
  return checked;
}

export class Archive {
  constructor(path) {
    this.root = resolve(path);
  }

  path(id) {
    return join(this.root, digestId(id));
  }

  async read(id, { full = false } = {}) {
    const directory = this.path(id);
    try {
      const manifest = await readJson(join(directory, manifestName));
      const reportBytes = await readBounded(join(directory, 'report.json'), maxManifestBytes);
      check(manifest?.schema === 1 && manifest.id === id, 'integrity', 'manifest identity mismatch');
      check(manifest.reportSha256 === sha256(reportBytes), 'integrity', 'report checksum mismatch');
      const report = decodeJson(reportBytes, 'report');
      checkReport(report, id);
      if (!full) return report;
      const controllers = await verifyControllers(directory, report);
      const traces = await verifyTraces(directory, report);
      return { report, controllers, traces };
    } catch (error) {
      if (error instanceof ArchiveError) throw error;
      if (error.code === 'ENOENT') {
        const existing = await stat(directory).catch((failure) => {
          if (failure.code !== 'ENOENT') throw failure;
          return null;
        });
        if (!existing) throw new ArchiveError('missing', 'evidence not found');
      }
      throw new ArchiveError('integrity', 'cannot read evidence: ' + error.message);
    }
  }

  async existing(id) {
    try {
      return await this.read(id, { full: true });
    } catch (error) {
      if (error.code !== 'missing') throw error;
      return null;
    }
  }

  correctionPath(id) {
    return join(this.root, correctionsNamespace, digestId(id));
  }

  async readCorrection(id) {
    const directory = this.correctionPath(digestId(id));
    try {
      const manifest = await readJson(join(directory, manifestName));
      const bytes = await readBounded(join(directory, 'correction.json'), maxManifestBytes);
      check(manifest?.schema === 1 && manifest.id === id, 'integrity', 'correction identity mismatch');
      check(manifest.recordSha256 === sha256(bytes), 'integrity', 'correction checksum mismatch');
      const record = decodeJson(bytes, 'correction');
      check(record?.id === id && typeof record.createdAt === 'string', 'integrity',
        'correction record identity mismatch');
      return record;
    } catch (error) {
      if (error instanceof ArchiveError) throw error;
      if (error.code === 'ENOENT') throw new ArchiveError('missing', 'correction not found');
      throw new ArchiveError('integrity', 'cannot read correction: ' + error.message);
    }
  }

  async existingCorrection(id) {
    try {
      return await this.readCorrection(id);
    } catch (error) {
      if (error.code !== 'missing') throw error;
      return null;
    }
  }

  async listCorrections({ limit = 100 } = {}) {
    check(Number.isSafeInteger(limit) && limit > 0 && limit <= 100,
      'invalid-limit', 'limit must be between 1 and 100');
    const namespace = join(this.root, correctionsNamespace);
    const entries = await readdir(namespace, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const records = [];
    for (const item of entries) {
      if (!item.isDirectory() || !digestPattern.test(item.name)) continue;
      const record = await this.readCorrection(item.name);
      records.push({
        id: record.id,
        createdAt: record.createdAt,
        caseId: record.request.caseId,
        originalReportId: record.originalReportId,
        correctedReportId: record.correctedReportId,
        statuses: {
          correctionEffect: record.comparisons.correctionEffect.status,
          componentEffect: record.comparisons.componentEffect.status,
        },
      });
    }
    return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
      .slice(0, limit);
  }

  async saveCorrection(id, record) {
    digestId(id);
    const namespace = join(this.root, correctionsNamespace);
    await mkdir(namespace, { recursive: true, mode: 0o700 });
    const target = this.correctionPath(id);
    const staging = await mkdtemp(join(namespace, '.pending-'));
    try {
      const bytes = Buffer.from(JSON.stringify(record, null, 2) + '\n');
      check(bytes.length <= maxManifestBytes, 'integrity', 'correction exceeds archive format limit');
      await syncWrite(join(staging, 'correction.json'), bytes);
      const manifest = { schema: 1, id, recordSha256: sha256(bytes) };
      await syncWrite(join(staging, manifestName), JSON.stringify(manifest) + '\n');
      await syncDirectory(staging);
      try {
        await rename(staging, target);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
        return { outcome: 'reused', record: await this.readCorrection(id) };
      }
      await syncDirectory(namespace);
      return { outcome: 'created', record };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async begin(id) {
    digestId(id);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(this.root, '.pending-'));
    return new Publication(this, id, staging);
  }

  async list({ limit = 100 } = {}) {
    check(Number.isSafeInteger(limit) && limit > 0 && limit <= 100,
      'invalid-limit', 'limit must be between 1 and 100');
    const entries = await readdir(this.root, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const reports = [];
    for (const item of entries) {
      if (!item.isDirectory() || !digestPattern.test(item.name)) continue;
      const report = await this.read(item.name);
      reports.push({
        id: report.id,
        createdAt: report.createdAt,
        suite: report.suite.id,
        decision: report.summary.decision,
        counts: report.summary.counts,
      });
    }
    return reports.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)).slice(0, limit);
  }
}

class Publication {
  constructor(archive, id, staging) {
    this.archive = archive;
    this.id = id;
    this.staging = staging;
  }

  async trace(index, role, bytes) {
    check(roles.includes(role) && Number.isInteger(index) && index >= 0 && index < 48,
      'invalid-trace', 'invalid trace slot');
    const name = rowName(index, role);
    await syncWrite(join(this.staging, name), bytes);
    return name;
  }

  async controller(role, bytes) {
    check(roles.includes(role), 'invalid-role', 'invalid controller role');
    await syncWrite(join(this.staging, role + '.elf'), bytes);
  }

  async commit(report) {
    checkReport(report, this.id);
    await verifyControllers(this.staging, report);
    await verifyTraces(this.staging, report);
    const bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
    check(bytes.length <= maxManifestBytes, 'integrity', 'report exceeds archive format limit');
    await syncWrite(join(this.staging, 'report.json'), bytes);
    const manifest = { schema: 1, id: this.id, reportSha256: sha256(bytes) };
    await syncWrite(join(this.staging, manifestName), JSON.stringify(manifest) + '\n');
    await syncDirectory(this.staging);
    try {
      await rename(this.staging, this.archive.path(this.id));
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      const existing = await this.archive.read(this.id, { full: true });
      return { outcome: 'reused', report: existing.report };
    }
    await syncDirectory(this.archive.root);
    return { outcome: 'created', report };
  }

  async discard() {
    await rm(this.staging, { recursive: true, force: true });
  }
}


import { join } from 'node:path';
import { identifier, integer, InputError, readBounded, sha256 } from '../contract/suite.mjs';
import { ArchiveError } from './archive.mjs';

function requireLine(condition, message) {
  if (!condition) throw new ArchiveError('integrity', message);
}

function cursorAround(cues, focus, radius) {
  if (!focus) {
    const first = cues[0]?.line ?? 1;
    return { start: Math.max(1, first - radius), end: first + radius };
  }
  const matches = cues.filter(({ event }) => event === focus);
  if (matches.length === 0) throw new InputError('event', 'not observed in this capture');
  if (matches.length > 1) throw new InputError('event', 'observed more than once in this capture');
  const [{ line }] = matches;
  return { start: Math.max(1, line - radius), end: line + radius };
}

function selectedLines(trace, { start, end }, cues) {
  const eventsByLine = new Map(cues.map((cue) => [cue.line, cue]));
  const excerpt = [];
  let offset = 0;
  for (let line = 1; offset < trace.length && line <= end; line += 1) {
    const newline = trace.indexOf(10, offset);
    const last = newline === -1 ? trace.length : newline;
    if (line >= start) {
      excerpt.push({
        line,
        text: trace.toString('utf8', offset, Math.min(last, offset + 2048)),
        complete: newline !== -1 && last - offset <= 2048,
        probe: eventsByLine.get(line) ?? null,
      });
    }
    offset = last + 1;
  }
  return excerpt;
}

export async function excerpt(archive, id, { caseId, role, event = null, radius = 3 }) {
  identifier(caseId, 'case');
  if (!['reference', 'candidate'].includes(role)) {
    throw new InputError('role', 'expected reference or candidate');
  }
  if (event !== null) identifier(event, 'event');
  integer(radius, 0, 20, 'radius');
  const report = await archive.read(id);
  const index = report.cases.findIndex(({ id: actual }) => actual === caseId);
  if (index === -1) throw new InputError('case', 'not part of this report');
  const { analysis, capture, traceFile } = report.cases[index][role];
  const expectedFile = String(index + 1).padStart(3, '0') + '-' + role + '.trace';
  requireLine(traceFile === expectedFile, 'invalid trace file reference');
  const trace = await readBounded(join(archive.path(id), expectedFile), report.limits.traceBytes);
  requireLine(trace.length === capture.traceBytes && sha256(trace) === capture.traceSha256,
    'trace checksum mismatch before excerpt');
  const position = cursorAround(analysis.cues, event, radius);
  const lines = selectedLines(trace, position, analysis.cues);
  return {
    id,
    caseId,
    role,
    trace: expectedFile,
    traceSha256: capture.traceSha256,
    termination: capture.termination,
    event,
    lines,
  };
}


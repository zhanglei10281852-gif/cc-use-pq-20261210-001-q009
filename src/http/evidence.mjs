import { createServer } from 'node:http';
import { ArchiveError } from '../evidence/archive.mjs';
import { integer, InputError } from '../contract/suite.mjs';
import { review } from '../evidence/review.mjs';

const reportPath = /^\/reports\/([0-9a-f]{64})(?:\/(verify))?$/;
const correctionItemPath = /^\/corrections\/([0-9a-f]{64})$/;

function send(response, status, body, extraHeaders = {}) {
  const json = JSON.stringify(body) + '\n';
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(json),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  response.end(json);
}

function parseLimit(query) {
  if ([...query.keys()].some((name) => name !== 'limit') || query.getAll('limit').length > 1) {
    throw new InputError('query', 'unsupported query parameters');
  }
  if (!query.has('limit')) return 25;
  const value = query.get('limit');
  if (!/^[1-9][0-9]{0,2}$/.test(value)) throw new InputError('limit', 'expected a positive integer');
  return integer(Number(value), 1, 100, 'limit');
}

function caseProjection(item) {
  return {
    id: item.id,
    decision: item.decision,
    pathChanged: item.pathChanged,
    reasons: item.reasons,
    reference: {
      termination: item.reference.capture.termination,
      buildPath: item.reference.analysis.path,
      observedRoute: item.reference.analysis.route,
    },
    candidate: {
      termination: item.candidate.capture.termination,
      buildPath: item.candidate.analysis.path,
      observedRoute: item.candidate.analysis.route,
    },
  };
}

function reportProjection(report) {
  return {
    schema: report.schema,
    id: report.id,
    createdAt: report.createdAt,
    suite: report.suite.id,
    controllers: {
      reference: report.controllers.reference.buildId,
      candidate: report.controllers.candidate.buildId,
    },
    summary: report.summary,
    cases: report.cases.map(caseProjection),
  };
}

function statusFor(error) {
  if (error instanceof InputError) return [400, 'invalid-request'];
  if (error instanceof ArchiveError && error.code === 'missing') return [404, 'report-not-found'];
  if (error instanceof ArchiveError && error.code === 'integrity') return [409, 'evidence-integrity'];
  return [500, 'query-failed'];
}

function correctionProjection(record) {
  return {
    id: record.id,
    createdAt: record.createdAt,
    kind: record.kind,
    originalReportId: record.originalReportId,
    correctedReportId: record.correctedReportId,
    suite: record.suite,
    caseId: record.request.caseId,
    readings: record.readings,
    provenance: record.request.provenance,
    referenceProbe: record.referenceProbe,
    comparisons: record.comparisons,
  };
}

async function handle(archive, request, response, settings) {
  if (request.method !== 'GET') {
    send(response, 405, { error: 'method-not-allowed' }, { allow: 'GET' });
    return;
  }
  if (!request.url?.startsWith('/') || request.url.startsWith('//')) {
    send(response, 400, { error: 'invalid-request-target' });
    return;
  }
  if (request.url.length > 512) {
    send(response, 414, { error: 'request-target-too-long' });
    return;
  }
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/reports') {
    const limit = parseLimit(url.searchParams);
    const reports = await archive.list({ limit });
    send(response, 200, { reports });
    return;
  }
  if (url.search) throw new InputError('query', 'unsupported query parameters');
  if (url.pathname === '/healthz') {
    send(response, 200, { status: 'ok' });
    return;
  }
  if (url.pathname === '/corrections') {
    const limit = parseLimit(url.searchParams);
    const corrections = await archive.listCorrections({ limit });
    send(response, 200, { corrections });
    return;
  }
  const correctionMatch = correctionItemPath.exec(url.pathname);
  if (correctionMatch) {
    if (url.search) throw new InputError('query', 'unsupported query parameters');
    send(response, 200, correctionProjection(await archive.readCorrection(correctionMatch[1])));
    return;
  }
  const match = reportPath.exec(url.pathname);
  if (!match) {
    send(response, 404, { error: 'route-not-found' });
    return;
  }
  const [, id, operation] = match;
  if (operation === 'verify') {
    if (settings.active >= settings.maximum) {
      send(response, 503, { error: 'verification-busy' }, { 'retry-after': '1' });
      return;
    }
    settings.active += 1;
    try {
      send(response, 200, await review(archive, id));
    } finally {
      settings.active -= 1;
    }
    return;
  }
  send(response, 200, reportProjection(await archive.read(id)));
}

export function evidenceServer(archive, { maximumVerifications = 2 } = {}) {
  const settings = {
    active: 0,
    maximum: integer(maximumVerifications, 1, 8, 'maximumVerifications'),
  };
  return createServer({ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 8192 },
    (request, response) => {
      handle(archive, request, response, settings).catch((error) => {
        const [status, code] = statusFor(error);
        if (!response.headersSent) send(response, status, { error: code });
        else response.destroy(error);
      });
    });
}


import { spawn } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { guestArguments, integer, sha256 } from '../contract/suite.mjs';

export const defaultLimits = Object.freeze({
  milliseconds: 3000,
  traceBytes: 3 * 1024 * 1024,
  stdoutBytes: 1024,
});
const emulatorName = 'qemu-x86_64';
const emulatorVersion = 'qemu-x86_64 version 7.2.22';
let emulatorPath;

async function executable(path) {
  try {
    await access(path, 1 /* X_OK */);
    return path;
  } catch {
    return null;
  }
}

async function resolveEmulator() {
  if (process.env.SORTLINE_QEMU) {
    const configured = await executable(process.env.SORTLINE_QEMU);
    if (!configured) throw new Error('configured emulator is not executable: ' + process.env.SORTLINE_QEMU);
    return configured;
  }
  const sourceRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const candidates = [
    join(sourceRoot, 'tools', 'emu', emulatorName),
    ...(process.env.PATH ?? '').split(':').filter(Boolean).map((directory) => join(directory, emulatorName)),
    join('/usr/bin', emulatorName),
  ];
  for (const candidate of candidates) {
    const found = await executable(candidate);
    if (found) return found;
  }
  throw new Error('no executable ' + emulatorName + ' was found');
}

export async function emulatorBinary() {
  emulatorPath ??= await resolveEmulator();
  return emulatorPath;
}

export function limits(raw = {}) {
  return {
    milliseconds: integer(raw.milliseconds ?? defaultLimits.milliseconds, 1, 15000, 'limits.milliseconds'),
    traceBytes: integer(raw.traceBytes ?? defaultLimits.traceBytes, 64, 8 * 1024 * 1024, 'limits.traceBytes'),
    stdoutBytes: integer(raw.stdoutBytes ?? defaultLimits.stdoutBytes, 1, 16384, 'limits.stdoutBytes'),
  };
}

function captureProcess(program, args, options, bounded, signal) {
  return new Promise((resolve) => {
    const start = performance.now();
    const process = spawn(program, args, options);
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let traceBytes = 0;
    let failure = null;
    let timer;
    function stop(kind) {
      if (failure) return;
      failure = kind;
      process.kill('SIGKILL');
    }
    const aborted = () => stop('cancelled');
    function collect(parts, chunk, used, cap, reason) {
      const space = cap - used;
      if (space > 0) parts.push(chunk.subarray(0, space));
      if (chunk.length > space) stop(reason);
      return Math.min(cap, used + chunk.length);
    }
    process.stdout.on('data', (chunk) => {
      stdoutBytes = collect(stdout, chunk, stdoutBytes, bounded.stdoutBytes, 'stdout-limit');
    });
    process.stderr.on('data', (chunk) => {
      traceBytes = collect(stderr, chunk, traceBytes, bounded.traceBytes, 'trace-limit');
    });
    process.on('error', (error) => {
      failure ??= 'spawn-' + (error.code ?? 'error').toLowerCase();
    });
    process.on('close', (code, terminationSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      const trace = Buffer.concat(stderr, traceBytes);
      const output = Buffer.concat(stdout, stdoutBytes);
      resolve({
        exitCode: code,
        signal: terminationSignal,
        termination: failure ?? (code === 0 ? 'complete' : (code === null ? 'signal' : 'guest-error')),
        milliseconds: Math.round(performance.now() - start),
        stdout: output.toString('utf8'),
        stdoutBytes,
        traceBytes,
        traceSha256: sha256(trace),
        trace,
      });
    });
    timer = setTimeout(() => stop('deadline'), bounded.milliseconds);
    if (signal?.aborted) aborted();
    else signal?.addEventListener('abort', aborted, { once: true });
  });
}

export async function inspectEmulator() {
  const binary = await emulatorBinary();
  const result = await captureProcess(binary, ['--version'], {
    env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }, { milliseconds: 1000, stdoutBytes: 1024, traceBytes: 1024 });
  if (result.termination !== 'complete') {
    throw new Error('QEMU is unavailable: ' + result.termination);
  }
  const [version] = result.stdout.split('\n');
  if (!/^qemu-x86_64 version 7\.2\.22(?: |$)/.test(version)) {
    throw new Error('unsupported QEMU build: ' + version);
  }
  return version;
}

export async function withControllers(controllers, callback) {
  const temporary = await mkdtemp(join(tmpdir(), 'sortline-execution-'));
  try {
    const paths = {};
    for (const [role, bytes] of Object.entries(controllers)) {
      if (role !== 'reference' && role !== 'candidate') throw new Error('invalid controller role');
      const path = join(temporary, role + '.elf');
      await writeFile(path, bytes, { mode: 0o500, flag: 'wx' });
      paths[role] = path;
    }
    return await callback(paths, temporary);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function captureController(path, reading, options) {
  const bounded = limits(options.limits);
  const binary = await emulatorBinary();
  const args = ['-singlestep', '-d', 'exec,nochain', path, ...guestArguments(reading)];
  return captureProcess(binary, args, {
    cwd: options.cwd,
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TZ: 'UTC' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }, bounded, options.signal);
}

export function captureRecord(capture, emulator) {
  return {
    emulator,
    termination: capture.termination,
    exitCode: capture.exitCode,
    signal: capture.signal,
    milliseconds: capture.milliseconds,
    stdout: capture.stdout,
    stdoutBytes: capture.stdoutBytes,
    traceBytes: capture.traceBytes,
    traceSha256: capture.traceSha256,
  };
}


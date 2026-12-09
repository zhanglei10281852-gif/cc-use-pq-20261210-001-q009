import { readBounded, sha256 } from '../contract/suite.mjs';

const maxElfBytes = 8 * 1024 * 1024;
const ptLoad = 1;
const ptInterp = 3;
const ptNote = 4;
const executable = 1;
const shtSymtab = 2;
const shtStrtab = 3;
const names = Object.freeze({
  cycle_begin: 'begin',
  valid_scan: 'valid',
  uncertain_scan: 'uncertain',
  battery_lane: 'battery',
  optical_lane: 'optical',
  mixed_lane: 'mixed',
  review_lane: 'review',
  route_commit: 'commit',
  cycle_end: 'end',
});

export class ElfError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'ElfError';
  }
}

function requireElf(condition, message) {
  if (!condition) throw new ElfError(message);
}

function range(bytes, offset, length, field) {
  requireElf(Number.isSafeInteger(offset) && Number.isSafeInteger(length) &&
    offset >= 0 && length >= 0 && offset <= bytes.length - length, field + ' is outside the ELF');
}

function offset64(bytes, position, field) {
  const value = bytes.readBigUInt64LE(position);
  requireElf(value <= BigInt(Number.MAX_SAFE_INTEGER), field + ' exceeds addressable file size');
  return Number(value);
}

function readHeader(bytes) {
  range(bytes, 0, 64, 'ELF header');
  requireElf(bytes.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])), 'invalid ELF magic');
  requireElf(bytes[4] === 2 && bytes[5] === 1 && bytes[6] === 1, 'expected little-endian ELF64');
  requireElf(bytes.readUInt16LE(16) === 2, 'expected a fixed-address ELF executable');
  requireElf(bytes.readUInt16LE(18) === 62, 'expected a Linux x86-64 controller');
  requireElf(bytes.readUInt32LE(20) === 1 && bytes.readUInt16LE(52) === 64,
    'unsupported ELF header layout');
  const header = {
    entry: bytes.readBigUInt64LE(24),
    phoff: offset64(bytes, 32, 'program table offset'),
    shoff: offset64(bytes, 40, 'section table offset'),
    phnum: bytes.readUInt16LE(56),
    shnum: bytes.readUInt16LE(60),
  };
  requireElf(bytes.readUInt16LE(54) === 56 && header.phnum > 0 && header.phnum <= 128,
    'unsupported program table layout');
  requireElf(bytes.readUInt16LE(58) === 64 && header.shnum > 0 && header.shnum <= 4096,
    'unsupported section table layout');
  range(bytes, header.phoff, header.phnum * 56, 'program table');
  range(bytes, header.shoff, header.shnum * 64, 'section table');
  return header;
}

function readPrograms(bytes, header) {
  const programs = [];
  for (let i = 0; i < header.phnum; i += 1) {
    const pos = header.phoff + i * 56;
    const type = bytes.readUInt32LE(pos);
    requireElf(type !== ptInterp, 'controller must be statically linked');
    if (type !== ptLoad && type !== ptNote) continue;
    const flags = bytes.readUInt32LE(pos + 4);
    const offset = offset64(bytes, pos + 8, 'segment offset');
    const address = bytes.readBigUInt64LE(pos + 16);
    const size = offset64(bytes, pos + 32, 'segment file size');
    const memory = bytes.readBigUInt64LE(pos + 40);
    range(bytes, offset, size, 'segment');
    if (type === ptLoad) {
      requireElf(memory >= BigInt(size) && address + memory <= 0xffffffffffffffffn,
        'invalid loaded segment extent');
      requireElf((flags & 3) !== 3, 'writable executable segments are unsupported');
    }
    programs.push({ type, flags, offset, address, size });
  }
  return programs;
}

function readBuildId(bytes, programs) {
  const found = new Set();
  for (const segment of programs.filter(({ type }) => type === ptNote)) {
    const limit = segment.offset + segment.size;
    let pos = segment.offset;
    while (pos + 12 <= limit) {
      const nameLength = bytes.readUInt32LE(pos);
      const valueLength = bytes.readUInt32LE(pos + 4);
      const type = bytes.readUInt32LE(pos + 8);
      const namePos = pos + 12;
      const valuePos = namePos + Math.ceil(nameLength / 4) * 4;
      const next = valuePos + Math.ceil(valueLength / 4) * 4;
      requireElf(next <= limit, 'program note is truncated');
      const owner = bytes.subarray(namePos, namePos + nameLength);
      if (type === 3 && owner.equals(Buffer.from([71, 78, 85, 0]))) {
        requireElf(valueLength === 20, 'expected a GNU SHA-1 build ID');
        found.add(bytes.subarray(valuePos, valuePos + valueLength).toString('hex'));
      }
      pos = next;
    }
  }
  requireElf(found.size === 1, 'expected exactly one GNU build ID');
  return [...found][0];
}

function readSections(bytes, header) {
  const sections = [];
  for (let i = 0; i < header.shnum; i += 1) {
    const pos = header.shoff + i * 64;
    const type = bytes.readUInt32LE(pos + 4);
    if (type !== shtSymtab && type !== shtStrtab) {
      sections.push({ type });
      continue;
    }
    const offset = offset64(bytes, pos + 24, 'section offset');
    const size = offset64(bytes, pos + 32, 'section size');
    const link = bytes.readUInt32LE(pos + 40);
    const stride = offset64(bytes, pos + 56, 'symbol entry size');
    range(bytes, offset, size, 'symbol or string section');
    sections.push({ type, offset, size, link, stride });
  }
  return sections;
}

function symbolName(bytes, strings, nameOffset) {
  requireElf(nameOffset < strings.size, 'symbol name offset exceeds string table');
  const pos = strings.offset + nameOffset;
  const end = bytes.indexOf(0, pos);
  requireElf(end >= pos && end < strings.offset + strings.size, 'unterminated symbol name');
  return bytes.toString('ascii', pos, end);
}

function executableRange(programs, pc, size) {
  return programs.some((segment) => segment.type === ptLoad &&
    (segment.flags & executable) !== 0 &&
    pc >= segment.address && pc + size <= segment.address + BigInt(segment.size));
}

function decodeSymbols(bytes, sections, programs) {
  const symbolTables = sections.filter(({ type }) => type === shtSymtab);
  requireElf(symbolTables.length === 1, 'controller needs a single full symbol table');
  const [table] = symbolTables;
  requireElf(table.stride === 24 && table.size % table.stride === 0,
    'invalid symbol table entry size');
  const strings = sections[table.link];
  requireElf(strings?.type === shtStrtab && strings.size > 0, 'symbol names are unavailable');
  const hits = new Map();
  for (let pos = table.offset; pos < table.offset + table.size; pos += table.stride) {
    if ((bytes[pos + 4] & 15) !== 2 || bytes.readUInt16LE(pos + 6) === 0) continue;
    const name = symbolName(bytes, strings, bytes.readUInt32LE(pos));
    if (!Object.hasOwn(names, name)) continue;
    const pc = bytes.readBigUInt64LE(pos + 8);
    const size = bytes.readBigUInt64LE(pos + 16);
    requireElf(size > 0n && executableRange(programs, pc, size), 'probe outside executable code: ' + name);
    requireElf(!hits.has(name), 'duplicate probe: ' + name);
    hits.set(name, { name, event: names[name], pc, size });
  }
  requireElf(hits.size === Object.keys(names).length, 'missing probes: ' +
    Object.keys(names).filter((name) => !hits.has(name)).join(', '));
  const probes = Array.from(hits.values()).sort((a, b) => a.pc < b.pc ? -1 : a.pc > b.pc ? 1 : 0);
  for (let i = 1; i < probes.length; i += 1) {
    const previous = probes[i - 1];
    requireElf(previous.pc + previous.size <= probes[i].pc, 'overlapping probe ranges');
  }
  return probes;
}

export function inspectElf(bytes) {
  if (!Buffer.isBuffer(bytes)) throw new ElfError('expected buffer');
  const header = readHeader(bytes);
  const programs = readPrograms(bytes, header);
  requireElf(executableRange(programs, header.entry, 1n), 'entry point outside executable code');
  const buildId = readBuildId(bytes, programs);
  const sections = readSections(bytes, header);
  const probes = decodeSymbols(bytes, sections, programs);
  return {
    sha256: sha256(bytes),
    buildId,
    length: bytes.length,
    kind: 'linux-x86_64-static-exec',
    entry: header.entry.toString(16).padStart(16, '0'),
    probes: probes.map(({ name, event, pc, size }) => ({
      name,
      event,
      pc: pc.toString(16).padStart(16, '0'),
      size: Number(size),
    })),
  };
}

export async function loadElf(path) {
  const bytes = await readBounded(path, maxElfBytes);
  return { bytes, description: inspectElf(bytes) };
}


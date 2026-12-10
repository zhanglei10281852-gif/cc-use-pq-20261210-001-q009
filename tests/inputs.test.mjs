import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBounded, decodeJson, guestArguments, loadSuite, normalizeSuite, suiteDigest } from '../src/contract/suite.mjs';
import { inspectElf, loadElf } from '../src/elf/controller.mjs';
import { emulatorBinary } from '../src/capture/qemu.mjs';

const suiteFixture = 'fixtures/intake.json';
const firmware = 'build/reference.elf';

async function suite() {
  return JSON.parse(await readFile(suiteFixture, 'utf8'));
}

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'sortline-input-test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('voltage, reflectance and readability retain their fixed order for the controller', async () => {
  const data = await loadSuite(suiteFixture);
  const material = data.cases.find(({ id }) => id === 'reflective');
  assert.deepEqual(guestArguments(material.reading), ['913', '0', '700', '1']);
  const unread = data.cases.find(({ id }) => id === 'unreadable');
  assert.deepEqual(guestArguments(unread.reading), ['4200', '1800', '700', '0']);
  assert.equal(material.expect.requireSamePath, true);
});

test('canonical suite identity survives property order and explicit default', async () => {
  const original = await suite();
  const changed = structuredClone(original);
  changed.cases[0].reading = {
    readable: true,
    reflectance: 510,
    millivolts: 1500,
    grams: 1200,
  };
  changed.cases[0].expect.requireSamePath = true;
  assert.deepEqual(normalizeSuite(changed), normalizeSuite(original));
  assert.equal(suiteDigest(changed), suiteDigest(original));
});

test('ordering is part of the evidence identity despite identical individual inputs', async () => {
  const original = await suite();
  const reordered = { ...original, cases: [...original.cases].reverse() };
  assert.notEqual(suiteDigest(reordered), suiteDigest(original));
  assert.equal(normalizeSuite(reordered).cases.at(-1).id, original.cases[0].id);
  const changed = structuredClone(original);
  changed.cases[0].expect.requireSamePath = false;
  assert.notEqual(suiteDigest(changed), suiteDigest(original));
});

test('repeated sensor values represent different named cases, while duplicated names are rejected', async () => {
  const original = await suite();
  const additional = structuredClone(original.cases[0]);
  additional.id = 'another-load';
  original.cases.push(additional);
  const normalized = normalizeSuite(original);
  assert.equal(normalized.cases.length, 6);
  assert.deepEqual(normalized.cases[0].reading, normalized.cases[5].reading);
  additional.id = original.cases[0].id;
  assert.throws(() => normalizeSuite(original), /duplicate case energized/);
});

test('a sensor passes exactly its documented endpoints', async () => {
  const raw = await suite();
  const [item] = raw.cases;
  item.reading = { grams: 0, millivolts: 60000, reflectance: 1000, readable: false };
  assert.deepEqual(guestArguments(normalizeSuite(raw).cases[0].reading), ['0', '60000', '1000', '0']);
  item.reading = { grams: 50000, millivolts: 0, reflectance: 0, readable: true };
  assert.deepEqual(guestArguments(normalizeSuite(raw).cases[0].reading), ['50000', '0', '0', '1']);
});

test('unsupported units and subtle type coercions fail before capture', async () => {
  const raw = await suite();
  const [item] = raw.cases;
  item.reading.kilograms = 1.2;
  assert.throws(() => normalizeSuite(raw), /reading.kilograms: unknown field/);
  delete item.reading.kilograms;
  item.reading.millivolts = '1500';
  assert.throws(() => normalizeSuite(raw), /reading.millivolts: expected an integer/);
  item.reading.millivolts = 1500;
  item.reading.readable = 1;
  assert.throws(() => normalizeSuite(raw), /reading.readable: expected a boolean/);
  item.reading.readable = true;
  item.reading.grams = 1.2;
  assert.throws(() => normalizeSuite(raw), /reading.grams: expected an integer/);
});

test('an absent acceptance rule cannot turn into a permissive wildcard', async () => {
  const raw = await suite();
  const [item] = raw.cases;
  delete item.expect.phase;
  assert.throws(() => normalizeSuite(raw), /expect.phase: field is required/);
  item.expect.phase = 'unknown';
  assert.throws(() => normalizeSuite(raw), /expect.phase: expected one of/);
  item.expect.phase = 'valid';
  item.expect.route = 'normal';
  assert.throws(() => normalizeSuite(raw), /expect.route: expected one of/);
  item.expect.route = 'battery';
  item.expect.requireSamePath = null;
  assert.throws(() => normalizeSuite(raw), /requireSamePath: expected a boolean/);
});

test('document parsing distinguishes invalid UTF-8, invalid JSON and excessive size', async (t) => {
  const path = join(await directory(t), 'input.json');
  await writeFile(path, Buffer.from([123, 255, 125]));
  await assert.rejects(loadSuite(path), /valid UTF-8 JSON/);
  await writeFile(path, '{"schema":');
  await assert.rejects(loadSuite(path), /valid UTF-8 JSON/);
  await writeFile(path, Buffer.alloc(96 * 1024 + 1, 32));
  await assert.rejects(loadSuite(path), /file of at most/);
  await writeFile(path, '{"v":1}');
  assert.deepEqual(decodeJson(await readBounded(path, 7), 'sample'), { v: 1 });
  await assert.rejects(readBounded(path, 6), /at most 6 bytes/);
});

test('suite length bounds stop unbounded case admission', async () => {
  const raw = await suite();
  const template = raw.cases[0];
  assert.throws(() => normalizeSuite({ ...raw, cases: [] }), /1–48/);
  raw.cases = Array.from({ length: 48 }, (_, index) => ({ ...template, id: 'slot-' + index }));
  assert.equal(normalizeSuite(raw).cases.length, 48);
  raw.cases.push({ ...template, id: 'extra' });
  assert.throws(() => normalizeSuite(raw), /1–48/);
});

test('ELF identity, symbols and loaded address agree with independent binutils', async () => {
  const { bytes, description } = await loadElf(firmware);
  const symbols = spawnSync('/usr/bin/nm', ['-n', firmware], { encoding: 'utf8' });
  assert.equal(symbols.status, 0, symbols.stderr);
  const notes = spawnSync('/usr/bin/readelf', ['-n', firmware], { encoding: 'utf8' });
  assert.equal(notes.status, 0, notes.stderr);
  assert.match(notes.stdout, new RegExp('Build ID: ' + description.buildId));
  assert.equal(description.length, bytes.length);
  assert.equal(description.probes.length, 9);
  for (const probe of description.probes) {
    assert.match(symbols.stdout, new RegExp('^' + probe.pc + ' T ' + probe.name + '$', 'm'));
    assert.ok(probe.size > 0);
  }
  const changed = await loadElf('build/rollout.elf');
  assert.notEqual(changed.description.sha256, description.sha256);
  assert.notEqual(changed.description.buildId, description.buildId);
  assert.deepEqual(changed.description.probes.map(({ event }) => event).sort(),
    description.probes.map(({ event }) => event).sort());
});

test('rejects short reads, wrong CPU, relocation, and inaccessible program or section tables', async () => {
  const bytes = await readFile(firmware);
  assert.throws(() => inspectElf(bytes.subarray(0, 63)), /ELF header is outside/);
  const wrongMagic = Buffer.from(bytes);
  wrongMagic[0] = 0;
  assert.throws(() => inspectElf(wrongMagic), /magic/);
  const wrongMachine = Buffer.from(bytes);
  wrongMachine.writeUInt16LE(183, 18);
  assert.throws(() => inspectElf(wrongMachine), /x86-64/);
  const relocation = Buffer.from(bytes);
  relocation.writeUInt16LE(3, 16);
  assert.throws(() => inspectElf(relocation), /fixed-address/);
  const badPrograms = Buffer.from(bytes);
  badPrograms.writeBigUInt64LE(BigInt(bytes.length - 4), 32);
  assert.throws(() => inspectElf(badPrograms), /program table is outside/);
  const badSections = Buffer.from(bytes);
  badSections.writeBigUInt64LE(9007199254740992n, 40);
  assert.throws(() => inspectElf(badSections), /exceeds addressable file size/);
});

test('stripped ELF is still executable, but cannot provide runtime ownership proof', async (t) => {
  const target = join(await directory(t), 'stripped.elf');
  const strip = spawnSync('/usr/bin/strip', ['-o', target, firmware], { encoding: 'utf8' });
  assert.equal(strip.status, 0, strip.stderr);
  /* Resolve the qemu-compatible executor the evidence tools use; the lab image
     has no system qemu under /usr/bin, but the execution contract is identical. */
  const emulator = await emulatorBinary();
  const run = spawnSync(emulator, [target, '913', '0', '700', '1'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, 'optical\n');
  await assert.rejects(loadElf(target), /full symbol table/);
});


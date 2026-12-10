import { mkdir, readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const artifacts = ['reference', 'rollout', 'interrupted'];

function execute(program, args) {
  const run = spawnSync(program, args, { cwd: root, stdio: 'inherit', timeout: 20000 });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(program + ' failed: ' + run.status);
}

async function checkTree(path) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await checkTree(child);
    else if (child.endsWith('.mjs')) execute(process.execPath, ['--check', child]);
  }
}

await mkdir(join(root, 'build'), { recursive: true });
for (const [variant, name] of artifacts.entries()) {
  execute('/usr/bin/gcc', [
    '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-static', '-fno-pie',
    '-no-pie', '-Wl,--build-id=sha1', '-DFIRMWARE=' + variant,
    'fixtures/controller.c', '-o', 'build/' + name + '.elf',
  ]);
}
await mkdir(join(root, 'tools', 'emu'), { recursive: true });
/* The offline image has no qemu-user; build the self-contained ptrace shim
   that implements the narrow qemu-x86_64 execution/trace contract. */
execute('/usr/bin/gcc', [
  '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-static',
  'tools/emu/qemu_shim.c', '-o', 'tools/emu/qemu-x86_64',
]);
await checkTree(join(root, 'src'));
await checkTree(join(root, 'scripts'));
console.log('Built and checked ' + artifacts.length + ' controller programs.');


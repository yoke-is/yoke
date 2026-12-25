import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export async function screenshotFolder(folder) {
  if (folder === '') throw new Error('Output folder must not be empty');
  const out = folder === undefined
    ? await mkdtemp(join(tmpdir(), 'yoke-browser-check-'))
    : resolve(folder);
  await mkdir(out, { recursive: true });
  console.log(`Screenshots: ${out}`);
  return out;
}

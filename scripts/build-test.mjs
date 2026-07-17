import esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const outdir = path.join(root, '.test-dist');
await fs.mkdir(outdir, { recursive: true });
await esbuild.build({
  entryPoints: [path.join(root, 'src/core.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  outfile: path.join(outdir, 'core.cjs'),
  logLevel: 'info'
});

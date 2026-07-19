import esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const root = path.resolve(import.meta.dirname);
// Where to deploy the built plugin, resolved in priority order. This repo lives
// outside any vault, so the dev vault path is per-machine rather than relative:
//   1. OVK_INSTALL_DIR env var — an isolated test vault (see /headless-obsidian),
//      so a dev build doesn't hot-reload your live Obsidian.
//   2. a git-ignored `.ovk-install-dir` file holding the target plugin dir, e.g.
//      /path/to/vault/.obsidian/plugins/obsidian-vibe-kanban — set once per machine.
//   3. ./dist inside this repo — safe default for a fresh clone or CI.
async function resolveInstallDir() {
  if (process.env.OVK_INSTALL_DIR) return path.resolve(process.env.OVK_INSTALL_DIR);
  try {
    const configured = (await fs.readFile(path.join(root, '.ovk-install-dir'), 'utf8')).trim();
    if (configured) return path.resolve(root, configured);
  } catch { /* no local override file — fall through to ./dist */ }
  return path.resolve(root, 'dist');
}
const installDir = await resolveInstallDir();
const watch = process.argv[2] === 'watch';

const context = await esbuild.context({
  entryPoints: [path.join(root, 'src/main.ts')],
  bundle: true,
  external: ['obsidian', 'electron', '@codemirror/state', '@codemirror/view'],
  format: 'cjs',
  target: 'es2022',
  logLevel: 'info',
  sourcemap: 'inline',
  outfile: path.join(installDir, 'main.js')
});

// The agent worker is a deliberately separate Node process. Unlike
// main.js it has no Obsidian imports and is started detached, so a card's Claude
// turn can keep running after the app (and this renderer bundle) exits.
const workerContext = await esbuild.context({
  entryPoints: [path.join(root, 'src/agent-worker.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2022',
  logLevel: 'info',
  sourcemap: 'inline',
  outfile: path.join(installDir, 'agent-worker.js')
});

await fs.mkdir(installDir, { recursive: true });
await Promise.all([
  fs.copyFile(path.join(root, 'manifest.json'), path.join(installDir, 'manifest.json')),
  fs.copyFile(path.join(root, 'styles.css'), path.join(installDir, 'styles.css'))
]);

if (watch) {
  await context.watch();
  await workerContext.watch();
  console.log(`Watching Obsidian Vibe Kanban → ${installDir}`);
} else {
  await context.rebuild();
  await workerContext.rebuild();
  await context.dispose();
  await workerContext.dispose();
}

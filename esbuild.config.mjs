import esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const root = path.resolve(import.meta.dirname);
// Default: deploy into the live vault's plugin dir. Override with OVK_INSTALL_DIR
// to build into an isolated test vault (see the /headless-obsidian workflow) so a
// dev build doesn't hot-reload the live Obsidian.
const installDir = process.env.OVK_INSTALL_DIR
  ? path.resolve(process.env.OVK_INSTALL_DIR)
  : path.resolve(root, '../../../.obsidian/plugins/obsidian-vibe-kanban');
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

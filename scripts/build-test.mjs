import esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const outdir = path.join(root, '.test-dist');
await fs.mkdir(outdir, { recursive: true });
await Promise.all(['core', 'card-open', 'board-template', 'agent-session', 'session-registry', 'agent-bridge', 'codex-bridge', 'agent-background', 'agent-composer', 'agent-worker', 'agent-format', 'projects', 'transcript-store', 'git-workspace', 'issue-relations', 'diff-model', 'review-comments', 'notifications', 'task-telemetry'].map((entry) => esbuild.build({
  entryPoints: [path.join(root, `src/${entry}.ts`)],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  outfile: path.join(outdir, `${entry}.cjs`),
  logLevel: 'info'
})));

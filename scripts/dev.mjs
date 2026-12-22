// Development server with watch mode: compiles once, then keeps the TypeScript compiler watching
// the server and the contracts package, and restarts Node whenever compiled output changes.
// No extra packages: `tsc --watch` and `node --watch` do the work. Run with `pnpm dev`.
//
// The compiler polls for changes instead of waiting for file events, because Docker Desktop on
// Windows often doesn't pass file events from a mounted folder into the container.
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tsc = require.resolve('typescript/bin/tsc');
const projects = ['packages/contracts/tsconfig.json', 'tsconfig.json'];
const polling = [
  '--watchFile',
  'priorityPollingInterval',
  '--watchDirectory',
  'dynamicPriorityPolling',
];

// The first build must finish before Node starts, or it would start without compiled code.
for (const project of projects) {
  const { status } = spawnSync(process.execPath, [tsc, '-p', project], { stdio: 'inherit' });
  if (status !== 0) {
    console.error(`Fix the TypeScript errors in ${project}, then start again.`);
    process.exit(status ?? 1);
  }
}

const children = [
  ...projects.map((project) =>
    spawn(process.execPath, [tsc, '-p', project, '--watch', '--preserveWatchOutput', ...polling], {
      stdio: 'inherit',
    }),
  ),
  spawn(
    process.execPath,
    ['--watch', '--watch-preserve-output', '--env-file-if-exists=.env', 'dist/main.js'],
    { stdio: 'inherit' },
  ),
];

let stopping = false;
const stop = (code = 0) => {
  if (stopping) {
    return;
  }
  stopping = true;
  for (const child of children) {
    child.kill('SIGTERM');
  }
  process.exitCode = code;
};

process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
// If any part stops on its own, stop the rest, so the container restarts cleanly.
for (const child of children) {
  child.on('exit', (code) => stop(code ?? 1));
}

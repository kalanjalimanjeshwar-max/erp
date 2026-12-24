#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const require = createRequire(import.meta.url);
const vitePackageJsonPath = require.resolve('vite/package.json');
const vitePackageJson = JSON.parse(fs.readFileSync(vitePackageJsonPath, 'utf8'));
const viteBinRelative =
  typeof vitePackageJson.bin === 'string'
    ? vitePackageJson.bin
    : vitePackageJson.bin?.vite;

if (!viteBinRelative) {
  console.error('[build-production] Unable to locate Vite CLI binary in vite/package.json.');
  process.exit(1);
}

const viteBinPath = path.resolve(path.dirname(vitePackageJsonPath), viteBinRelative);
const extraArgs = process.argv.slice(2);

// 1. Build frontend static SPA bundle -> dist/
const viteResult = spawnSync(process.execPath, [viteBinPath, 'build', ...extraArgs], {
  cwd: projectRoot,
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_ENV: 'production',
  },
});

if (viteResult.error) {
  console.error('[build-production] Failed to invoke Vite build:', viteResult.error);
  process.exit(1);
}

if (viteResult.signal) {
  process.kill(process.pid, viteResult.signal);
}

if ((viteResult.status ?? 0) !== 0) {
  process.exit(viteResult.status ?? 1);
}

// 2. Build production Node.js server bundle -> dist-server/server.js (no tsx required at runtime)
const distServerDir = path.resolve(projectRoot, 'dist-server');
fs.rmSync(distServerDir, { recursive: true, force: true });
fs.mkdirSync(distServerDir, { recursive: true });

const esbuild = await import('esbuild');
await esbuild.build({
  entryPoints: [path.resolve(projectRoot, 'server.ts')],
  outfile: path.resolve(distServerDir, 'server.js'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  packages: 'external',
  sourcemap: true,
  logLevel: 'info',
  banner: {
    js: '// CoreERP compiled production server bundle (Node.js 22 ESM). Run via: node dist-server/server.js',
  },
});

console.log('[build-production] Built frontend (dist/) and server (dist-server/server.js) successfully.');

#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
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

// 1b. Verify PWA static assets copied into dist/ and stamp a unique Service Worker cache version
const distDir = path.resolve(projectRoot, 'dist');
const requiredPwaDistAssets = [
  'manifest.webmanifest',
  'sw.js',
  'offline.html',
  'icon.svg',
  'pwa-192x192.png',
  'pwa-512x512.png',
  'pwa-maskable-512x512.png',
  'apple-touch-icon.png',
];
for (const assetName of requiredPwaDistAssets) {
  const assetPath = path.resolve(distDir, assetName);
  if (!fs.existsSync(assetPath)) {
    console.error(`[build-production] Missing required PWA asset in dist/: ${assetName}`);
    process.exit(1);
  }
}

const distSwPath = path.resolve(distDir, 'sw.js');
const swTemplate = fs.readFileSync(distSwPath, 'utf8');
const SW_VERSION_PLACEHOLDER = '__COREERP_SW_VERSION__';
if (!swTemplate.includes(SW_VERSION_PLACEHOLDER)) {
  console.error('[build-production] dist/sw.js is missing SW version placeholder.');
  process.exit(1);
}
const swBuildVersion = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
fs.writeFileSync(distSwPath, swTemplate.replaceAll(SW_VERSION_PLACEHOLDER, swBuildVersion), 'utf8');
console.log(`[build-production] Stamped dist/sw.js cache version: ${swBuildVersion}`);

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

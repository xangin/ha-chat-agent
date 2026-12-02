import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve the official, unmodified Codex native binary shipped in @openai/codex's
// platform package. Login, status and chat all use this one binary and one CODEX_HOME.

function targetTriple(): { pkg: string; triple: string } {
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : null;
  if (!arch) throw new Error(`unsupported CPU architecture: ${process.arch}`);
  if (process.platform === 'linux') {
    return { pkg: `@openai/codex-linux-${arch}`, triple: arch === 'x64' ? 'x86_64-unknown-linux-musl' : 'aarch64-unknown-linux-musl' };
  }
  if (process.platform === 'darwin') {
    return { pkg: `@openai/codex-darwin-${arch}`, triple: arch === 'x64' ? 'x86_64-apple-darwin' : 'aarch64-apple-darwin' };
  }
  throw new Error(`unsupported platform: ${process.platform}`);
}

function findPackageDir(pkg: string): string | null {
  for (let d = import.meta.dirname; path.dirname(d) !== d; d = path.dirname(d)) {
    const p = path.join(d, 'node_modules', pkg);
    if (fs.existsSync(path.join(p, 'package.json'))) return p;
  }
  return null;
}

let cachedBin: string | null = null;

export function codexBinaryPath(): string {
  if (cachedBin) return cachedBin;
  const override = process.env.HCA_CODEX_BINARY;
  const { pkg, triple } = targetTriple();
  const dir = override ? null : findPackageDir(pkg);
  const bin = override ?? (dir ? path.join(dir, 'vendor', triple, 'bin', 'codex') : '');
  if (!bin) throw new Error(`${pkg} is not installed`);
  fs.accessSync(bin, fs.constants.X_OK);
  cachedBin = bin;
  return bin;
}

let cachedVersion: string | null = null;

export function codexPackageVersion(): string {
  if (cachedVersion) return cachedVersion;
  const dir = findPackageDir('@openai/codex');
  try {
    cachedVersion = dir ? (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version: string }).version : 'unknown';
  } catch {
    cachedVersion = 'unknown';
  }
  return cachedVersion;
}

export const __test = { targetTriple, fileURLToPath };

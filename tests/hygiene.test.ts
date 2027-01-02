import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = process.cwd();
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'dist-preview', 'coverage']);
const IGNORED_FILES = new Set(['package-lock.json']);
const TEXT_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.html',
  '.css',
  '.yml',
  '.yaml',
  '.svg',
]);

// Build sensitive signatures dynamically so this test never triggers itself.
const PRIVATE_KEY_HEADER_RE = new RegExp(
  `${'-'.repeat(5)}BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY${'-'.repeat(5)}`,
);
const TAILNET_HOST_RE = /\b([a-z0-9-]+)\.ts\.net\b/gi;
const ALLOWED_TAILNET_SUBDOMAINS = new Set(['example-tailnet']);
const HOME_PATH_RE = /\/(?:home|Users)\/[a-zA-Z0-9._-]+\//g;
const REMOTE_CTRL_RE = new RegExp(['antigravity', 'google', 'com/r/'].join('\\.'), 'gi');
const SECRET_TOKEN_RE = /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9._-]{20,})\b/g;

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      if (IGNORED_FILES.has(entry.name)) continue;
      if (TEXT_EXTS.has(path.extname(entry.name))) {
        out.push(full);
      }
    }
  }
  return out;
}

describe('public repository privacy and secret hygiene', () => {
  it('contains no real private tailnet domains, host home paths, remote control URLs, or secrets', () => {
    const violations: string[] = [];
    for (const filePath of walkFiles(REPO_ROOT)) {
      const rel = path.relative(REPO_ROOT, filePath);
      const content = fs.readFileSync(filePath, 'utf8');

      for (const match of content.matchAll(TAILNET_HOST_RE)) {
        const sub = (match[1] ?? '').toLowerCase();
        if (!ALLOWED_TAILNET_SUBDOMAINS.has(sub)) {
          violations.push(`${rel}: private tailnet domain "${match[0]}"`);
        }
      }

      if (HOME_PATH_RE.test(content)) {
        HOME_PATH_RE.lastIndex = 0;
        for (const match of content.matchAll(HOME_PATH_RE)) {
          violations.push(`${rel}: host home path "${match[0]}"`);
        }
      }

      if (REMOTE_CTRL_RE.test(content)) {
        REMOTE_CTRL_RE.lastIndex = 0;
        violations.push(`${rel}: remote control URL reference`);
      }

      if (SECRET_TOKEN_RE.test(content)) {
        SECRET_TOKEN_RE.lastIndex = 0;
        violations.push(`${rel}: potential secret token prefix`);
      }

      if (PRIVATE_KEY_HEADER_RE.test(content)) {
        violations.push(`${rel}: potential private key header`);
      }
    }

    expect(violations).toEqual([]);
  });
});

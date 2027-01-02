import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = process.cwd();
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'dist-preview', 'coverage']);
const IGNORED_FILES = new Set(['package-lock.json', '.DS_Store']);
const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.pdf',
  '.zip',
  '.gz',
  '.br',
  '.wasm',
]);

// Build sensitive signatures dynamically so this test never triggers itself.
const PRIVATE_KEY_HEADER_RE = new RegExp(
  `${'-'.repeat(5)}BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY${'-'.repeat(5)}`,
);
const TAILNET_HOST_RE = /\b([a-z0-9-]+)\.ts\.net\b/gi;
const ALLOWED_TAILNET_SUBDOMAINS = new Set(['example-tailnet']);
const HOME_PATH_RE = /(?:^|[^a-zA-Z0-9._-])(\/(?:home|Users)\/[a-zA-Z0-9._-]+(?:\/|\b))/g;
const REMOTE_CTRL_RE = new RegExp(['antigravity', 'google', 'com/r/'].join('\\.'), 'gi');
const SECRET_TOKEN_RE = /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9._-]{20,})\b/g;

function shouldSkipFile(filePath: string): boolean {
  const base = path.basename(filePath);
  if (IGNORED_FILES.has(base) || base.endsWith('.local')) return true;
  if (BINARY_EXTS.has(path.extname(base).toLowerCase())) return true;
  return false;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name) || entry.name.endsWith('.local')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile() && !shouldSkipFile(full)) {
      out.push(full);
    }
  }
  return out;
}

function listRepoFiles(root: string): string[] {
  try {
    const output = execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] },
    ).toString('utf8');
    return output
      .split('\0')
      .filter(Boolean)
      .map((rel) => path.join(root, rel))
      .filter((full) => !shouldSkipFile(full) && fs.existsSync(full) && fs.statSync(full).isFile());
  } catch {
    return walkFiles(root);
  }
}

describe('public repository privacy and secret hygiene', () => {
  it('contains no real private tailnet domains, host home paths, remote control URLs, or secrets', () => {
    const violations: string[] = [];
    for (const filePath of listRepoFiles(REPO_ROOT)) {
      const rel = path.relative(REPO_ROOT, filePath);
      const buf = fs.readFileSync(filePath);
      if (buf.includes(0)) continue;
      const content = buf.toString('utf8');

      for (const match of content.matchAll(TAILNET_HOST_RE)) {
        const sub = (match[1] ?? '').toLowerCase();
        if (!ALLOWED_TAILNET_SUBDOMAINS.has(sub)) {
          violations.push(`${rel}: private tailnet domain "${match[0]}"`);
        }
      }

      if (HOME_PATH_RE.test(content)) {
        HOME_PATH_RE.lastIndex = 0;
        for (const match of content.matchAll(HOME_PATH_RE)) {
          violations.push(`${rel}: host home path "${match[1]}"`);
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

  it('catches bare and nested home paths and ignores *.local files and dirs', () => {
    const bareLinux = ['', 'home', 'alice'].join('/');
    const bareMac = ['', 'Users', 'alice'].join('/');
    const nested = ['', 'home', 'alice', 'project'].join('/');
    expect(bareLinux.match(HOME_PATH_RE)).toEqual([bareLinux]);
    expect(bareMac.match(HOME_PATH_RE)).toEqual([bareMac]);
    expect(nested.match(HOME_PATH_RE)).toEqual([`${bareLinux}/`]);
    expect(`https://example.com${bareLinux}`.match(HOME_PATH_RE)).toBeNull();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-hygiene-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'scratch.local'));
      fs.writeFileSync(path.join(tmpDir, 'scratch.local', 'note.md'), nested);
      fs.writeFileSync(path.join(tmpDir, 'notes.local'), bareLinux);
      fs.writeFileSync(path.join(tmpDir, '.gitignore'), 'dist\n');
      fs.writeFileSync(path.join(tmpDir, 'script.sh'), '#!/bin/sh\n');
      const scanned = walkFiles(tmpDir).map((p) => path.relative(tmpDir, p)).sort();
      expect(scanned).toEqual(['.gitignore', 'script.sh']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

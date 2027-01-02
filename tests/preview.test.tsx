import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import {
  HOST_STATE_KEY,
  PLAYER_SESSION_KEY,
  THEME_KEY,
  parsePreviewPrNumber,
  resolveStorageKeys,
} from '../src/protocol/storage';

const SYNC_SCRIPT = path.resolve(process.cwd(), 'scripts/gh-pages-sync.mjs');

function runGit(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function runSync(args: string[]): string {
  return execFileSync(process.execPath, [SYNC_SCRIPT, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function listBranchFiles(bareRepoDir: string, branch = 'gh-pages'): string[] {
  const out = runGit(['ls-tree', '-r', '--name-only', branch], bareRepoDir);
  return out ? out.split('\n').sort() : [];
}

function readBranchFile(bareRepoDir: string, filePath: string, branch = 'gh-pages'): string {
  return runGit(['show', `${branch}:${filePath}`], bareRepoDir);
}

describe('PR preview helpers and UI', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('validates preview PR numbers strictly', () => {
    expect(parsePreviewPrNumber('42')).toBe('42');
    expect(parsePreviewPrNumber('  7  ')).toBe('7');
    expect(parsePreviewPrNumber('0')).toBeNull();
    expect(parsePreviewPrNumber('-1')).toBeNull();
    expect(parsePreviewPrNumber('abc')).toBeNull();
    expect(parsePreviewPrNumber('../1')).toBeNull();
    expect(parsePreviewPrNumber('42a')).toBeNull();
    expect(parsePreviewPrNumber('')).toBeNull();
    expect(parsePreviewPrNumber(undefined)).toBeNull();
    expect(parsePreviewPrNumber(null)).toBeNull();
  });

  it('namespaces game/session keys per PR while keeping theme shared', () => {
    expect(resolveStorageKeys(null)).toEqual({
      hostStateKey: 'cb_host_state_v1',
      playerSessionKey: 'cb_player_session_v1',
      themeKey: 'cb_theme_v1',
    });
    expect(resolveStorageKeys('42')).toEqual({
      hostStateKey: 'pr42:cb_host_state_v1',
      playerSessionKey: 'pr42:cb_player_session_v1',
      themeKey: 'cb_theme_v1',
    });
    expect(resolveStorageKeys('../42')).toEqual({
      hostStateKey: 'cb_host_state_v1',
      playerSessionKey: 'cb_player_session_v1',
      themeKey: 'cb_theme_v1',
    });
    expect(HOST_STATE_KEY).toBe('cb_host_state_v1');
    expect(PLAYER_SESSION_KEY).toBe('cb_player_session_v1');
    expect(THEME_KEY).toBe('cb_theme_v1');
  });

  it('renders normal Online pill when VITE_PREVIEW_PR is unset', () => {
    render(<App />);
    expect(screen.getByText('Online')).toBeInTheDocument();
    expect(screen.queryByText(/^PR #/)).not.toBeInTheDocument();
  });

  it('renders compact PR pill with short SHA tooltip and hides Offline Ready in preview mode', () => {
    vi.stubEnv('VITE_PREVIEW_PR', '42');
    vi.stubEnv('VITE_PREVIEW_SHA', 'ABCDEF1234567890');
    render(<App />);

    const pill = screen.getByText('PR #42');
    expect(pill).toBeInTheDocument();
    expect(pill).toHaveAttribute('title', 'Preview build for PR #42 (abcdef1)');
    expect(screen.queryByText('Offline Ready')).not.toBeInTheDocument();
    expect(screen.queryByText('Online')).not.toBeInTheDocument();
  });

  it('shows Offline · PR #<N>, omits invalid SHA tooltip, and skips SW readiness probe in preview mode', () => {
    const origOnLine = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    const origSw = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    const readySpy = vi.fn(() => Promise.resolve({} as ServiceWorkerRegistration));
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: {}, ready: readySpy },
    });

    try {
      vi.stubEnv('VITE_PREVIEW_PR', '42');
      vi.stubEnv('VITE_PREVIEW_SHA', 'not-a-sha');
      render(<App />);

      const pill = screen.getByText('Offline · PR #42');
      expect(pill).toBeInTheDocument();
      expect(pill).toHaveAttribute('title', 'Preview build for PR #42');
      expect(screen.queryByText('Offline Ready')).not.toBeInTheDocument();
      expect(readySpy).not.toHaveBeenCalled();
    } finally {
      if (origOnLine) Object.defineProperty(navigator, 'onLine', origOnLine);
      else delete (navigator as unknown as Record<string, unknown>).onLine;
      if (origSw) Object.defineProperty(navigator, 'serviceWorker', origSw);
      else delete (navigator as unknown as Record<string, unknown>).serviceWorker;
    }
  });
});

describe('gh-pages-sync script', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const dir of tempRoots.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupTestRepo() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gh-pages-test-'));
    tempRoots.push(root);

    const bareDir = path.join(root, 'remote.git');
    const workDir = path.join(root, 'work');
    fs.mkdirSync(bareDir);
    fs.mkdirSync(workDir);

    runGit(['init', '--bare', bareDir], root);
    runGit(['init', '-b', 'main'], workDir);
    runGit(['config', 'user.name', 'Test User'], workDir);
    runGit(['config', 'user.email', 'test@example.com'], workDir);
    fs.writeFileSync(path.join(workDir, 'package.json'), '{"name":"confidence-board"}\n');
    runGit(['add', 'package.json'], workDir);
    runGit(['commit', '-m', 'Initial commit'], workDir);
    runGit(['remote', 'add', 'origin', bareDir], workDir);
    runGit(['push', 'origin', 'main'], workDir);

    const makeBundle = (name: string, files: Record<string, string>) => {
      const dir = path.join(root, name);
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      }
      return dir;
    };

    return { root, bareDir, workDir, makeBundle };
  }

  it('handles cleanup before gh-pages exists as a safe no-op', () => {
    const { workDir } = setupTestRepo();
    const out = runSync(['--mode', 'cleanup', '--pr', '12', '--repo-dir', workDir]);
    expect(out).toMatch(/No remote gh-pages branch yet/);
  });

  it('manages prod, multiple PR previews, stale prod file removal, and cleanup cleanly', () => {
    const { bareDir, workDir, makeBundle } = setupTestRepo();

    const prod1 = makeBundle('prod1', {
      'index.html': 'prod-v1',
      'old-asset.js': 'stale',
    });
    const pr42 = makeBundle('pr42', {
      'index.html': 'pr-42',
      'assets/app.js': 'js-42',
    });
    const pr99 = makeBundle('pr99', {
      'index.html': 'pr-99',
    });
    const prod2 = makeBundle('prod2', {
      'index.html': 'prod-v2',
      'new-asset.js': 'fresh',
    });

    // 1. Initial prod creates orphan gh-pages without leaking package.json from main
    runSync([
      '--mode',
      'prod',
      '--source',
      prod1,
      '--sha',
      '1111111abcdef',
      '--repo-dir',
      workDir,
    ]);
    expect(listBranchFiles(bareDir)).toEqual(['.nojekyll', 'index.html', 'old-asset.js']);
    expect(readBranchFile(bareDir, 'index.html')).toBe('prod-v1');

    // 2. Deploy PR #42 preview preserving prod & .nojekyll
    runSync([
      '--mode',
      'preview',
      '--pr',
      '42',
      '--source',
      pr42,
      '--sha',
      '2222222abcdef',
      '--repo-dir',
      workDir,
    ]);
    expect(listBranchFiles(bareDir)).toEqual([
      '.nojekyll',
      'index.html',
      'old-asset.js',
      'pr-preview/pr-42/assets/app.js',
      'pr-preview/pr-42/index.html',
    ]);
    expect(readBranchFile(bareDir, 'pr-preview/pr-42/index.html')).toBe('pr-42');

    // 3. Deploy PR #99 preview preserving prod & PR #42
    runSync([
      '--mode',
      'preview',
      '--pr',
      '99',
      '--source',
      pr99,
      '--repo-dir',
      workDir,
    ]);
    expect(listBranchFiles(bareDir)).toEqual([
      '.nojekyll',
      'index.html',
      'old-asset.js',
      'pr-preview/pr-42/assets/app.js',
      'pr-preview/pr-42/index.html',
      'pr-preview/pr-99/index.html',
    ]);

    // 4. Second prod removes stale root files while keeping .nojekyll and both previews
    runSync([
      '--mode',
      'prod',
      '--source',
      prod2,
      '--sha',
      '3333333abcdef',
      '--repo-dir',
      workDir,
    ]);
    expect(listBranchFiles(bareDir)).toEqual([
      '.nojekyll',
      'index.html',
      'new-asset.js',
      'pr-preview/pr-42/assets/app.js',
      'pr-preview/pr-42/index.html',
      'pr-preview/pr-99/index.html',
    ]);
    expect(readBranchFile(bareDir, 'index.html')).toBe('prod-v2');

    // 5. Cleanup PR #42 removes only PR #42
    runSync(['--mode', 'cleanup', '--pr', '42', '--repo-dir', workDir]);
    expect(listBranchFiles(bareDir)).toEqual([
      '.nojekyll',
      'index.html',
      'new-asset.js',
      'pr-preview/pr-99/index.html',
    ]);

    // 6. Cleanup PR #99 removes PR #99 and empty pr-preview/ dir
    runSync(['--mode', 'cleanup', '--pr', '99', '--repo-dir', workDir]);
    expect(listBranchFiles(bareDir)).toEqual(['.nojekyll', 'index.html', 'new-asset.js']);

    // 7. Re-deploying identical prod bundle is a no-op
    const noopOut = runSync(['--mode', 'prod', '--source', prod2, '--repo-dir', workDir]);
    expect(noopOut).toBe('No changes to publish.');

    // No dangling local orphan branch left behind
    expect(runGit(['branch', '--list', 'gh-pages*'], workDir)).toBe('');
  });

  it('retries push on transient rejection and succeeds on subsequent attempt', () => {
    const { bareDir, workDir, makeBundle } = setupTestRepo();
    const prod = makeBundle('prod', { 'index.html': 'v1' });
    const hookDir = path.join(bareDir, 'hooks');
    const hookPath = path.join(hookDir, 'pre-receive');
    const markerPath = path.join(bareDir, 'rejected-once');
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(
      hookPath,
      `#!/bin/sh\nif [ ! -f "${markerPath}" ]; then\n  touch "${markerPath}"\n  exit 1\nfi\nexit 0\n`,
      { mode: 0o755 },
    );

    const out = runSync(['--mode', 'prod', '--source', prod, '--sha', 'abcdef1', '--repo-dir', workDir]);
    expect(out).toContain('attempt 2');
    expect(listBranchFiles(bareDir)).toEqual(['.nojekyll', 'index.html']);
  });

  it('rejects invalid PR numbers, remotes, and branches', () => {
    const { workDir } = setupTestRepo();
    for (const bad of ['0', '../x', 'abc', '-5']) {
      expect(() =>
        runSync(['--mode', 'cleanup', '--pr', bad, '--repo-dir', workDir]),
      ).toThrow();
    }
    expect(() =>
      runSync(['--mode', 'cleanup', '--pr', '1', '--remote', '--upload-pack=x', '--repo-dir', workDir]),
    ).toThrow();
    expect(() =>
      runSync(['--mode', 'cleanup', '--pr', '1', '--branch', '-bad', '--repo-dir', workDir]),
    ).toThrow();
  });

  it('rejects symlinks and .git entries inside build artifact source directories', () => {
    const { root, workDir, makeBundle } = setupTestRepo();
    const withGit = makeBundle('with-git', { 'index.html': 'ok', '.git/config': 'bad' });
    expect(() =>
      runSync(['--mode', 'preview', '--pr', '7', '--source', withGit, '--repo-dir', workDir]),
    ).toThrow(/\.git/);

    const secretFile = path.join(root, 'secret.txt');
    fs.writeFileSync(secretFile, 'do-not-publish');
    const withLink = makeBundle('with-link', { 'index.html': 'ok' });
    fs.symlinkSync(secretFile, path.join(withLink, 'leak.txt'));
    expect(() =>
      runSync(['--mode', 'preview', '--pr', '8', '--source', withLink, '--repo-dir', workDir]),
    ).toThrow(/symlink/i);
  });
});

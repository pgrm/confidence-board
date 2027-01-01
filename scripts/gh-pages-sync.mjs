import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VALID_MODES = new Set(['prod', 'preview', 'cleanup']);
const PR_NUMBER_RE = /^[1-9]\d*$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const MAX_ATTEMPTS = 4;
const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function remoteBranchExists(remote, branch, repoDir) {
  try {
    const out = runGit(['ls-remote', '--exit-code', '--heads', remote, branch], repoDir);
    return out.length > 0;
  } catch (err) {
    if (err && typeof err === 'object' && 'status' in err && err.status === 2) {
      return false;
    }
    throw err;
  }
}

function copyDirContents(sourceDir, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const entry of fs.readdirSync(sourceDir)) {
    if (entry === '.git') {
      throw new Error(`Refusing to copy disallowed ".git" entry from ${sourceDir}`);
    }
    const srcPath = path.join(sourceDir, entry);
    const dstPath = path.join(targetDir, entry);
    const st = fs.lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlink from build artifact: ${srcPath}`);
    }
    if (st.isDirectory()) {
      copyDirContents(srcPath, dstPath);
    } else if (st.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    } else {
      throw new Error(`Refusing to copy non-regular file from build artifact: ${srcPath}`);
    }
  }
}

function ensureNoJekyll(worktreeDir) {
  fs.writeFileSync(path.join(worktreeDir, '.nojekyll'), '');
}

function formatShortSha(sha) {
  if (!sha) return '';
  const trimmed = String(sha).trim();
  return SHA_RE.test(trimmed) ? trimmed.slice(0, 7).toLowerCase() : '';
}

function buildCommitMessage(mode, pr, sha) {
  const shortSha = formatShortSha(sha);
  const suffix = shortSha ? ` (${shortSha})` : '';
  if (mode === 'prod') return `Deploy production${suffix}`;
  if (mode === 'preview') return `Deploy PR #${pr} preview${suffix}`;
  return `Remove PR #${pr} preview`;
}

function applyMutation(worktreeDir, { mode, pr, source }) {
  const previewRoot = path.join(worktreeDir, 'pr-preview');

  if (mode === 'prod') {
    for (const entry of fs.readdirSync(worktreeDir)) {
      if (entry === '.git' || entry === '.nojekyll' || entry === 'pr-preview') continue;
      fs.rmSync(path.join(worktreeDir, entry), { recursive: true, force: true });
    }
    copyDirContents(source, worktreeDir);
    ensureNoJekyll(worktreeDir);
    return;
  }

  if (mode === 'preview') {
    ensureNoJekyll(worktreeDir);
    const prDir = path.join(previewRoot, `pr-${pr}`);
    fs.rmSync(prDir, { recursive: true, force: true });
    copyDirContents(source, prDir);
    return;
  }

  // cleanup
  const prDir = path.join(previewRoot, `pr-${pr}`);
  fs.rmSync(prDir, { recursive: true, force: true });
  if (fs.existsSync(previewRoot) && fs.readdirSync(previewRoot).length === 0) {
    fs.rmSync(previewRoot, { recursive: true, force: true });
  }
}

function validateOptions(options) {
  const {
    mode,
    pr = null,
    source = null,
    remote = 'origin',
    branch = 'gh-pages',
    repoDir = process.cwd(),
  } = options;

  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid --mode "${mode}". Expected one of: prod, preview, cleanup.`);
  }
  if (typeof remote !== 'string' || !remote || remote.startsWith('-') || /\s/.test(remote)) {
    throw new Error(`Invalid --remote "${remote}".`);
  }
  if (typeof branch !== 'string' || !branch || branch.startsWith('-') || /\s/.test(branch)) {
    throw new Error(`Invalid --branch "${branch}".`);
  }
  if ((mode === 'preview' || mode === 'cleanup') && (typeof pr !== 'string' || !PR_NUMBER_RE.test(pr))) {
    throw new Error(`Invalid --pr "${pr}". Expected a positive integer.`);
  }
  if (mode === 'prod' || mode === 'preview') {
    if (!source) {
      throw new Error(`--source is required for mode "${mode}".`);
    }
    const resolvedSource = path.resolve(source);
    if (!fs.existsSync(resolvedSource) || !fs.statSync(resolvedSource).isDirectory()) {
      throw new Error(`Source directory does not exist or is not a directory: ${resolvedSource}`);
    }
    return {
      mode,
      pr: mode === 'preview' ? pr : null,
      source: resolvedSource,
      remote,
      branch,
      repoDir: path.resolve(repoDir),
      sha: options.sha ?? '',
      maxAttempts: options.maxAttempts ?? MAX_ATTEMPTS,
      retryDelayMs: options.retryDelayMs ?? 1500,
    };
  }

  return {
    mode,
    pr,
    source: null,
    remote,
    branch,
    repoDir: path.resolve(repoDir),
    sha: options.sha ?? '',
    maxAttempts: options.maxAttempts ?? MAX_ATTEMPTS,
    retryDelayMs: options.retryDelayMs ?? 1500,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function syncGhPages(rawOptions) {
  const opts = validateOptions(rawOptions);
  const commitMessage = buildCommitMessage(opts.mode, opts.pr, opts.sha);

  for (let attempt = 1; attempt <= opts.maxAttempts; attempt += 1) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pages-sync-'));
    let worktreeAdded = false;
    let orphanBranch = null;
    try {
      const exists = remoteBranchExists(opts.remote, opts.branch, opts.repoDir);
      if (!exists) {
        if (opts.mode === 'cleanup') {
          return { changed: false, skipped: true, reason: 'no-remote-branch' };
        }
        orphanBranch = `gh-pages-tmp-${process.pid}-${Date.now()}-${attempt}`;
        runGit(['worktree', 'add', '--no-checkout', '--detach', tmpDir], opts.repoDir);
        worktreeAdded = true;
        runGit(['checkout', '--orphan', orphanBranch], tmpDir);
        runGit(['read-tree', '--empty'], tmpDir);
      } else {
        runGit(['fetch', '--depth=1', opts.remote, opts.branch], opts.repoDir);
        runGit(['worktree', 'add', '--detach', tmpDir, 'FETCH_HEAD'], opts.repoDir);
        worktreeAdded = true;
      }

      applyMutation(tmpDir, opts);

      runGit(['add', '-A'], tmpDir);
      const status = runGit(['status', '--porcelain'], tmpDir);
      if (!status) {
        return { changed: false, skipped: false, reason: 'no-changes' };
      }

      runGit(
        [
          '-c',
          `user.name=${BOT_NAME}`,
          '-c',
          `user.email=${BOT_EMAIL}`,
          'commit',
          '-m',
          commitMessage,
        ],
        tmpDir,
      );

      try {
        runGit(['push', opts.remote, `HEAD:refs/heads/${opts.branch}`], tmpDir);
        return { changed: true, skipped: false, message: commitMessage, attempt };
      } catch (pushErr) {
        if (attempt >= opts.maxAttempts) {
          throw pushErr;
        }
        const delay = opts.retryDelayMs * attempt;
        console.warn(
          `Push attempt ${attempt}/${opts.maxAttempts} failed; retrying in ${delay}ms...`,
        );
        await sleep(delay);
      }
    } finally {
      if (worktreeAdded) {
        try {
          runGit(['worktree', 'remove', '--force', tmpDir], opts.repoDir);
        } catch {
          // ignore cleanup failure
        }
      }
      if (orphanBranch) {
        try {
          runGit(['branch', '-D', orphanBranch], opts.repoDir);
        } catch {
          // ignore cleanup failure
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
      try {
        runGit(['worktree', 'prune'], opts.repoDir);
      } catch {
        // ignore cleanup failure
      }
    }
  }

  throw new Error('Exhausted push retry attempts.');
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    const key = token.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`Missing value for flag --${key}`);
    }
    args[key] = val;
    i += 1;
  }

  const allowed = new Set(['mode', 'pr', 'source', 'sha', 'remote', 'branch', 'repo-dir']);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown flag: --${key}`);
    }
  }

  return {
    mode: args.mode,
    pr: args.pr,
    source: args.source,
    sha: args.sha,
    remote: args.remote,
    branch: args.branch,
    repoDir: args['repo-dir'],
  };
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const result = await syncGhPages(parsed);
  if (result.skipped) {
    console.log(`No remote ${parsed.branch || 'gh-pages'} branch yet; nothing to clean up.`);
  } else if (!result.changed) {
    console.log('No changes to publish.');
  } else {
    console.log(`${result.message} (attempt ${result.attempt}).`);
  }
}

const isCliEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCliEntry) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

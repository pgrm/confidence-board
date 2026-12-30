import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const VITE_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'vite');

function findBrowserExecutable() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return undefined;
}

const CHROMIUM_PATH = findBrowserExecutable();

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to acquire ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function startPreviewServer(port) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      VITE_BIN,
      ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderrBuf = '';
    let stdoutBuf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill('SIGTERM');
      reject(new Error(`vite preview startup timed out\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`));
    }, 10000);

    proc.stdout.on('data', (chunk) => {
      const text = String(chunk);
      stdoutBuf += text;
      if (!settled && text.includes(`http://127.0.0.1:${port}`)) {
        settled = true;
        clearTimeout(timer);
        resolve(proc);
      }
    });
    proc.stderr.on('data', (chunk) => {
      stderrBuf += String(chunk);
    });
    proc.on('exit', (code) => {
      if (!settled && code !== null && code !== 0) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`vite preview exited with code ${code}\nstderr: ${stderrBuf}`));
      }
    });
  });
}

async function readRawQrCode(page) {
  const summary = page.locator('dialog[open] summary', { hasText: 'Copy / inspect raw code' });
  await summary.click();
  const val = await page.locator('dialog[open] textarea[readonly]').inputValue();
  assert.ok(
    val && (val.startsWith('W1:') || val.startsWith('E1:')),
    `Unexpected QR payload: ${val.slice(0, 40)}`,
  );
  return val;
}

async function pasteQrCode(page, code) {
  const textarea = page.locator('dialog[open] textarea');
  if (!(await textarea.isVisible().catch(() => false))) {
    await page.locator('dialog[open] button', { hasText: 'Paste code manually' }).click();
    await textarea.waitFor({ state: 'visible', timeout: 5000 });
  }
  await textarea.fill(code);
  await page.locator('dialog[open] button', { hasText: 'Submit Code' }).click();
}

async function closeOpenDialog(page) {
  const closeBtn = page.locator('dialog[open] button', { hasText: 'Close' }).first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
  }
}

async function run() {
  const port = await pickFreePort();
  const url = `http://127.0.0.1:${port}/`;
  const server = await startPreviewServer(port);
  let browser;
  const pageErrors = [];

  try {
    browser = await chromium.launch({
      ...(CHROMIUM_PATH ? { executablePath: CHROMIUM_PATH } : {}),
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });

    // -----------------------------------------------------------------------
    // Check 0: PWA manifest & Service Worker served cleanly
    // -----------------------------------------------------------------------
    const checkCtx = await browser.newContext();
    const checkPage = await checkCtx.newPage();
    const manifestRes = await checkPage.request.get(`${url}manifest.webmanifest`);
    assert.equal(manifestRes.status(), 200, 'manifest.webmanifest must return 200');
    const swRes = await checkPage.request.get(`${url}sw.js`);
    assert.equal(swRes.status(), 200, 'sw.js must return 200');
    await checkCtx.close();
    console.log('PASS [0] PWA manifest.webmanifest and sw.js served HTTP 200');

    // -----------------------------------------------------------------------
    // Scenario 1: Real Chromium WebRTC DataChannel Pairing + True/False + Number Line
    // -----------------------------------------------------------------------
    const hostCtx = await browser.newContext();
    const playerCtx = await browser.newContext();
    const hostPage = await hostCtx.newPage();
    const playerPage = await playerCtx.newPage();
    hostPage.on('pageerror', (e) => pageErrors.push(`Host: ${e.message}`));
    playerPage.on('pageerror', (e) => pageErrors.push(`Player: ${e.message}`));
    hostPage.on('console', (m) => {
      if (m.type() === 'error') console.log('[HOST ERROR]', m.text());
    });
    playerPage.on('console', (m) => {
      if (m.type() === 'error') console.log('[PLAYER ERROR]', m.text());
    });

    await hostPage.goto(url);
    await playerPage.goto(url);

    // Host creates table
    await hostPage.getByPlaceholder('e.g. Alex').fill('Alice');
    await hostPage.getByRole('button', { name: 'Create Table (Host)' }).click();
    const roomCode = (await hostPage.locator('.room-code').textContent()).trim();
    assert.match(roomCode, /^[0-9A-Z]{6}$/);

    // Host starts WebRTC pairing -> reads real W1: Offer QR
    await hostPage.getByRole('button', { name: 'Pair Wi-Fi (QR)' }).click();
    await hostPage.locator('dialog[open] textarea[readonly]').waitFor({ state: 'attached' });
    const offerCode = await readRawQrCode(hostPage);
    assert.ok(offerCode.startsWith('W1:'), 'Expected real W1: WebRTC Offer');

    // Player enters room code + name, scans Offer QR -> gets real W1: Answer QR
    await playerPage.getByRole('button', { name: 'Join Existing Room' }).click();
    await playerPage.getByPlaceholder('e.g. K7M2P9').fill(roomCode);
    await playerPage.getByPlaceholder('Player 1 name').fill('Bob');
    await playerPage.getByRole('button', { name: /Join via Local Wi-Fi WebRTC/ }).click();
    await pasteQrCode(playerPage, offerCode);
    await playerPage.locator('dialog[open] h2', { hasText: 'Show Answer QR to Host (2/2)' }).waitFor();
    const answerCode = await readRawQrCode(playerPage);
    assert.ok(answerCode.startsWith('W1:'), 'Expected real W1: WebRTC Answer');

    // Host advances to Step 2 and pastes Answer QR -> real DataChannel opens!
    await hostPage.getByRole('button', { name: 'Step 2: Scan Answer QR' }).click();
    await pasteQrCode(hostPage, answerCode);

    await playerPage.getByText('Wi-Fi Connected').waitFor({ timeout: 10000 });
    await hostPage.getByText(/Bob joined via Local Wi-Fi!/).waitFor({ timeout: 10000 });
    console.log('PASS [1a] Real Chromium WebRTC DataChannel connected via W1: SDP pairing');

    // Host starts game -> Round 1 True/False over live WebRTC
    await hostPage.getByRole('button', { name: /Start Game \(2 Players\)/ }).click();
    await hostPage.getByRole('button', { name: 'True / False' }).click();

    // Player automatically receives Round 1 True/False over WebRTC and locks in TRUE + 10
    await playerPage.getByRole('button', { name: 'True' }).waitFor({ timeout: 5000 });
    await playerPage.getByRole('button', { name: 'True' }).click();
    await playerPage.getByRole('button', { name: 'Token 10' }).click();
    await playerPage.getByRole('button', { name: 'Lock In Bet (10)' }).click();
    await hostPage.getByText('1/2 locked').waitFor({ timeout: 5000 });

    // Host locks in FALSE + 4
    const hostBetCard = hostPage.getByRole('button', { name: 'Lock In Bet' }).locator('..');
    await hostBetCard.getByRole('button', { name: 'False' }).click();
    await hostBetCard.getByRole('button', { name: 'Token 4' }).click();
    await hostBetCard.getByRole('button', { name: 'Lock In Bet (4)' }).click();
    await hostPage.getByText('2/2 locked').waitFor({ timeout: 5000 });

    // Host reveals TRUE -> Player automatically receives live reveal over WebRTC!
    const revealCard = hostPage.getByText('Ready to reveal? Enter card answer:').locator('..');
    await revealCard.getByRole('button', { name: 'True' }).click();
    await revealCard.getByRole('button', { name: 'Reveal Answers & Score' }).click();
    await playerPage.getByText('KEEP +10').waitFor({ timeout: 5000 });

    // Friendship override for Alice -> Host commits -> Round 2 Number Line over WebRTC!
    await hostPage.getByRole('button', { name: 'Override' }).first().click();
    await hostPage.getByText('KEEP +4').waitFor();
    await hostPage.getByRole('button', { name: 'Commit & Next Round' }).click();
    await hostPage.getByRole('button', { name: 'Number Line' }).click();

    await playerPage.getByPlaceholder(/384,400/).waitFor({ timeout: 5000 });
    await playerPage.getByPlaceholder(/384,400/).fill('1.5k');
    await playerPage.getByRole('button', { name: 'Lock In Estimate' }).click();
    await hostPage.getByPlaceholder(/384,400/).fill('500');
    await hostPage.getByRole('button', { name: 'Lock In Estimate' }).click();
    await hostPage.getByText('2/2 locked').waitFor({ timeout: 5000 });
    await hostPage.getByRole('button', { name: 'Reveal Number Line' }).click();
    await hostPage.getByRole('button', { name: 'Open Betting' }).click();

    await playerPage.getByText('500 – 1,500').waitFor({ timeout: 5000 });
    await playerPage.getByRole('button', { name: /500 – 1,500/ }).click();
    await playerPage.getByRole('button', { name: 'Token 8' }).click();
    await playerPage.getByRole('button', { name: 'Lock In Bet (8)' }).click();
    await hostPage.getByRole('button', { name: /< 500/ }).click();
    await hostPage.getByRole('button', { name: 'Token 2' }).click();
    await hostPage.getByRole('button', { name: 'Lock In Bet (2)' }).click();
    await hostPage.getByPlaceholder(/384,400/).fill('1000');
    await hostPage.getByRole('button', { name: 'Reveal Answers & Score' }).click();
    await playerPage.getByText('KEEP +8').waitFor({ timeout: 5000 });
    console.log('PASS [1b] Full True/False + Friendship Override + 2-phase Number Line over live WebRTC');

    // -----------------------------------------------------------------------
    // Scenario 2: Reload Recovery + Mid-Round QR-RPC Failover
    // -----------------------------------------------------------------------
    await hostPage.getByRole('button', { name: 'Commit & Next Round' }).click();
    await hostPage.getByRole('button', { name: 'More or Less' }).click();

    await playerPage.reload();
    await playerPage.getByRole('button', { name: 'Resume' }).click();
    await playerPage.getByRole('button', { name: 'Reconnect Wi-Fi' }).waitFor({ timeout: 5000 });

    // Player switches to QR-RPC backup & submits bet via E1: QR without losing progress
    await playerPage.getByRole('button', { name: 'Use QR-RPC' }).click();
    await playerPage.getByRole('button', { name: 'More' }).click();
    await playerPage.getByRole('button', { name: 'Token 7' }).click();
    await playerPage.getByRole('button', { name: 'Lock In Bet (7)' }).click();
    const failoverQr = await readRawQrCode(playerPage);
    await closeOpenDialog(playerPage);

    // Host reloads too and resumes!
    await hostPage.reload();
    await hostPage.getByRole('button', { name: 'Resume' }).click();
    await hostPage.getByRole('button', { name: /Scan Player QR/ }).click();
    await pasteQrCode(hostPage, failoverQr);
    await hostPage.getByText(/Locked in 1 bet/).waitFor({ timeout: 5000 });
    console.log('PASS [2] Reload recovery + mid-round WebRTC -> E1: QR-RPC failover');

    await hostCtx.close();
    await playerCtx.close();

    // -----------------------------------------------------------------------
    // Scenario 3: Shared Player Phone (2 seats) Privacy Curtain -> 1 Batched QR + Take Over
    // -----------------------------------------------------------------------
    const h3Ctx = await browser.newContext();
    const p3Ctx = await browser.newContext();
    const h3 = await h3Ctx.newPage();
    const p3 = await p3Ctx.newPage();
    h3.on('pageerror', (e) => pageErrors.push(`Host3: ${e.message}`));
    p3.on('pageerror', (e) => pageErrors.push(`Player3: ${e.message}`));

    await h3.goto(url);
    await p3.goto(url);

    await h3.getByPlaceholder('e.g. Alex').fill('Host');
    await h3.getByRole('button', { name: 'Create Table (Host)' }).click();
    const r3 = (await h3.locator('.room-code').textContent()).trim();

    await p3.getByRole('button', { name: 'Join Existing Room' }).click();
    await p3.getByPlaceholder('e.g. K7M2P9').fill(r3);
    await p3.getByPlaceholder('Player 1 name').fill('Bob');
    await p3.getByRole('button', { name: '+ Share Phone' }).click();
    await p3.getByPlaceholder('Player 2 name').fill('Carol');
    await p3.getByRole('button', { name: /Join via QR-RPC/ }).click();
    const joinQr = await readRawQrCode(p3);
    await closeOpenDialog(p3);

    await h3.getByRole('button', { name: 'Scan QR-RPC Join' }).click();
    await pasteQrCode(h3, joinQr);
    await h3.getByText(/Bob, Carol joined via QR-RPC!/).waitFor();
    await h3.getByRole('button', { name: /Start Game \(3 Players\)/ }).click();
    await h3.getByRole('button', { name: 'True / False' }).click();

    // Shared Player phone locks both seats behind privacy curtain -> 1 batched QR
    await p3.getByRole('button', { name: /Bob/ }).click();
    await p3.getByRole('button', { name: /I am Bob/ }).click();
    await p3.getByRole('button', { name: 'True' }).click();
    await p3.getByRole('button', { name: 'Token 9' }).click();
    await p3.getByRole('button', { name: 'Lock In Bet (9)' }).click();

    await p3.getByRole('button', { name: /Carol/ }).click();
    await p3.getByRole('button', { name: /I am Carol/ }).click();
    await p3.getByRole('button', { name: 'False' }).click();
    await p3.getByRole('button', { name: 'Token 3' }).click();
    await p3.getByRole('button', { name: 'Lock In Bet (3)' }).click();

    const batchBetQr = await readRawQrCode(p3);
    await closeOpenDialog(p3);

    await h3.getByRole('button', { name: /Scan Player QR/ }).click();
    await pasteQrCode(h3, batchBetQr);
    await h3.getByText(/Locked in 2 bets/).waitFor();
    await h3.getByText('2/3 locked').waitFor();

    // Host reveals, commits, then takes over Bob mid-game!
    const r3Reveal = h3.getByText('Ready to reveal? Enter card answer:').locator('..');
    await r3Reveal.getByRole('button', { name: 'True' }).click();
    await r3Reveal.getByRole('button', { name: 'Reveal Answers & Score' }).click();
    await h3.getByRole('button', { name: 'Commit & Next Round' }).click();
    await h3.getByRole('button', { name: 'Seats & Sync' }).click();
    await h3.getByRole('button', { name: 'Take Over' }).first().click();
    await h3.getByText(/Took over Bob on Host phone/).waitFor();
    await h3.getByText('(9 pts)').waitFor();
    console.log('PASS [3] Shared 2-seat Player phone batched QR + mid-game Host Take Over');

    await h3Ctx.close();
    await p3Ctx.close();

    assert.equal(pageErrors.length, 0, `Uncaught page errors: ${pageErrors.join(' | ')}`);
    console.log('ALL CHROMIUM E2E SCENARIOS PASSED');
  } finally {
    if (browser) await browser.close();
    server.kill('SIGTERM');
  }
}

run().catch((err) => {
  console.error('E2E FAILED:', err);
  process.exit(1);
});

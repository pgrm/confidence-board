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
const ANSI_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(text) {
  return text.replace(ANSI_RE, '');
}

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

function stopServer(proc) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) {
      resolve();
      return;
    }
    const forceTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 3000);
    proc.once('exit', () => {
      clearTimeout(forceTimer);
      resolve();
    });
    try {
      proc.kill('SIGTERM');
    } catch {
      clearTimeout(forceTimer);
      resolve();
    }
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
    const readyRe = new RegExp(`http://127\\.0\\.0\\.1:${port}(?:/|\\b)`);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void stopServer(proc).then(() =>
        reject(
          new Error(
            `vite preview startup timed out\nstdout: ${stripAnsi(stdoutBuf)}\nstderr: ${stripAnsi(stderrBuf)}`,
          ),
        ),
      );
    }, 15000);

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.stdout.on('data', (chunk) => {
      stdoutBuf += String(chunk);
      if (!settled && readyRe.test(stripAnsi(stdoutBuf))) {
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
        reject(new Error(`vite preview exited with code ${code}\nstderr: ${stripAnsi(stderrBuf)}`));
      }
    });
  });
}

function attachErrorListeners(page, label, pageErrors, consoleErrors) {
  page.on('pageerror', (e) => pageErrors.push(`${label}: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') {
      consoleErrors.push(`${label}: ${m.text()}`);
    }
  });
}

async function readRawQrCode(page) {
  const summary = page.locator('dialog[open] summary', { hasText: 'Copy / inspect raw code' });
  await summary.click();
  const val = await page.locator('dialog[open] textarea[readonly]').inputValue();
  assert.ok(
    val &&
      (val.startsWith('C1:') ||
        val.startsWith('W1:') ||
        val.startsWith('E1:') ||
        val.includes('#r=') ||
        val.includes('#e=E1:')),
    `Unexpected QR payload: ${val.slice(0, 60)}`,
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
  const consoleErrors = [];

  const onSig = () => {
    void stopServer(server).then(() => process.exit(130));
  };
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);

  try {
    try {
      browser = await chromium.launch({
        ...(CHROMIUM_PATH ? { executablePath: CHROMIUM_PATH } : {}),
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
      });

      // -----------------------------------------------------------------------
      // Check 0: PWA manifest, icons, Service Worker activation & real OFFLINE reload
      // -----------------------------------------------------------------------
      const pwaCtx = await browser.newContext();
      const pwaPage = await pwaCtx.newPage();
      attachErrorListeners(pwaPage, 'PWA', pageErrors, consoleErrors);
      const manifestRes = await pwaPage.request.get(`${url}manifest.webmanifest`);
      assert.equal(manifestRes.status(), 200, 'manifest.webmanifest must return 200');
      const swRes = await pwaPage.request.get(`${url}sw.js`);
      assert.equal(swRes.status(), 200, 'sw.js must return 200');
      const iconRes = await pwaPage.request.get(`${url}apple-touch-icon.png`);
      assert.equal(iconRes.status(), 200, 'apple-touch-icon.png must return 200');

      await pwaPage.goto(url);
      await pwaPage.evaluate(async () => {
        if (!navigator.serviceWorker) throw new Error('Service Worker API unavailable');
        await navigator.serviceWorker.ready;
        if (!navigator.serviceWorker.controller) {
          await new Promise((resolve) => {
            navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
            setTimeout(resolve, 4000);
          });
        }
      });
      await pwaPage.reload();
      await pwaPage.getByText('Offline Ready', { exact: true }).waitFor({ timeout: 5000 });
      await pwaCtx.setOffline(true);
      await pwaPage.reload();
      await pwaPage.getByText('Travel-Ready Table Companion').waitFor({ timeout: 5000 });
      await pwaCtx.close();
      console.log('PASS [0] PWA manifest, PNG icon, SW precache, and offline reload verified');

      // -----------------------------------------------------------------------
      // Scenario 1: Real Chromium WebRTC DataChannel Pairing + True/False + Number Line
      // -----------------------------------------------------------------------
      const hostCtx = await browser.newContext();
      const playerCtx = await browser.newContext();
      const hostPage = await hostCtx.newPage();
      const playerPage = await playerCtx.newPage();
      attachErrorListeners(hostPage, 'Host', pageErrors, consoleErrors);
      attachErrorListeners(playerPage, 'Player', pageErrors, consoleErrors);

      await hostPage.goto(url);
      await playerPage.goto(url);

      await hostPage.getByPlaceholder('e.g. Alex').fill('Alice');
      await hostPage.getByRole('button', { name: 'Create Table (Host)' }).click();
      const roomCode = (await hostPage.locator('.room-code').textContent()).trim();
      assert.match(roomCode, /^[0-9A-Z]{6}$/);

      await hostPage.getByText('Join QR #1 · 1 Phone at a Time').waitFor({ timeout: 10000 });
      await hostPage.getByRole('button', { name: 'Enlarge QR' }).click();
      await hostPage.locator('dialog[open] textarea[readonly]').waitFor({ state: 'attached' });
      const offerCode = await readRawQrCode(hostPage);
      assert.ok(
        offerCode.includes('#r=') && offerCode.includes('&w=W1:'),
        `Expected URL-wrapped W1: WebRTC Offer, got: ${offerCode.slice(0, 80)}`,
      );
      await closeOpenDialog(hostPage);

      // Player opens Host's single Join QR URL directly -> 1 Return QR (C1:) joins AND upgrades to Live Wi-Fi!
      await playerPage.goto(offerCode);
      await playerPage.getByPlaceholder('Player 1 name').fill('Bob');
      await playerPage.getByRole('button', { name: /Join Table \(Show Return QR\)/ }).click();
      await playerPage.locator('dialog[open] h2', { hasText: 'Show Return QR to Host' }).waitFor();
      const returnCode = await readRawQrCode(playerPage);
      assert.ok(returnCode.startsWith('C1:'), `Expected C1: combined Return QR, got: ${returnCode.slice(0, 40)}`);
      console.log(`INFO Combined C1 Return QR size: ${returnCode.length} chars`);

      await hostPage.getByRole('button', { name: /Scan Player's Return QR/ }).click();
      await pasteQrCode(hostPage, returnCode);

      await playerPage.getByText('Live Wi-Fi Connected').waitFor({ timeout: 10000 });
      await hostPage.getByText(/Bob connected over Live Wi-Fi!/).waitFor({ timeout: 10000 });
      console.log('PASS [1a] Unified 1-QR Join (C1:) joined immediately & upgraded to Live Wi-Fi');

      await hostPage.getByRole('button', { name: /Start Game 1 \(2 Players\)/ }).click();
      await hostPage.getByRole('button', { name: 'True / False' }).click();

      await playerPage.getByRole('button', { name: 'True' }).waitFor({ timeout: 5000 });
      await playerPage.getByRole('button', { name: 'True' }).click();
      await playerPage.getByRole('button', { name: 'Token 10' }).click();
      await playerPage.getByRole('button', { name: 'Lock In Bet (10)' }).click();
      await hostPage.getByText('1/2 locked').waitFor({ timeout: 5000 });

      const hostBetCard = hostPage.getByRole('button', { name: 'Lock In Bet' }).locator('..');
      await hostBetCard.getByRole('button', { name: 'False' }).click();
      await hostBetCard.getByRole('button', { name: 'Token 4' }).click();
      await hostBetCard.getByRole('button', { name: 'Lock In Bet (4)' }).click();
      await hostPage.getByText('2/2 locked').waitFor({ timeout: 5000 });

      const revealCard = hostPage.getByText('Ready to reveal? Enter card answer:').locator('..');
      await revealCard.getByRole('button', { name: 'True' }).click();
      await revealCard.getByRole('button', { name: 'Reveal Answers & Score' }).click();
      await playerPage.getByText('KEEP +10').waitFor({ timeout: 5000 });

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

      await playerPage.getByRole('button', { name: 'Use Offline QR' }).click();
      await playerPage.getByRole('button', { name: 'More' }).click();
      await playerPage.getByRole('button', { name: 'Token 7' }).click();
      await playerPage.getByRole('button', { name: 'Lock In Bet (7)' }).click();
      const failoverQr = await readRawQrCode(playerPage);
      await closeOpenDialog(playerPage);

      await hostPage.reload();
      await hostPage.getByRole('button', { name: 'Resume' }).click();
      await hostPage.getByText(/1 Phone Disconnected/).waitFor({ timeout: 5000 });
      await hostPage.getByRole('button', { name: /Scan Player QR \(Batched or Single\)/ }).click();
      await pasteQrCode(hostPage, failoverQr);
      await hostPage.getByText(/Locked in 1 bet/).waitFor({ timeout: 5000 });
      console.log('PASS [2] Reload recovery + mid-round Live Wi-Fi -> Offline QR failover');

      await hostCtx.close();
      await playerCtx.close();

      // -----------------------------------------------------------------------
      // Scenario 3: Shared Player Phone (2 seats) Batched QR + Take Over
      // -----------------------------------------------------------------------
      const h3Ctx = await browser.newContext();
      const p3Ctx = await browser.newContext();
      const h3 = await h3Ctx.newPage();
      const p3 = await p3Ctx.newPage();
      attachErrorListeners(h3, 'Host3', pageErrors, consoleErrors);
      attachErrorListeners(p3, 'Player3', pageErrors, consoleErrors);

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
      await p3.getByRole('button', { name: /Join Table \(Offline QR\)/ }).click();
      const joinQr = await readRawQrCode(p3);
      await closeOpenDialog(p3);

      await h3.getByRole('button', { name: /Scan Player's Return QR/ }).click();
      await pasteQrCode(h3, joinQr);
      await h3.getByText(/Bob, Carol joined via Offline QR!/).waitFor();
      await h3.getByRole('button', { name: /Start Game 1 \(3 Players\)/ }).click();
      await h3.getByRole('button', { name: 'True / False' }).click();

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

      const r3Reveal = h3.getByText('Ready to reveal? Enter card answer:').locator('..');
      await r3Reveal.getByRole('button', { name: 'True' }).click();
      await r3Reveal.getByRole('button', { name: 'Reveal Answers & Score' }).click();
      await h3.getByRole('button', { name: 'Commit & Next Round' }).click();
      await h3.getByRole('button', { name: 'Seats & Sync' }).click();
      await h3.getByRole('button', { name: 'Take Over' }).first().click();
      await h3.getByText(/Took over Bob on Host phone/).waitFor();
      const bobRow = h3.locator('.player-row', { hasText: 'Bob' }).first();
      await bobRow.getByText('(9 pts)').waitFor();
      console.log('PASS [3] Shared 2-seat Player phone batched QR + mid-game Host Take Over');

      await h3Ctx.close();
      await p3Ctx.close();

      // -----------------------------------------------------------------------
      // Scenario 4: 1-Round Tie Game -> Final Standings (both #1)
      // -----------------------------------------------------------------------
      const h4Ctx = await browser.newContext();
      const h4 = await h4Ctx.newPage();
      attachErrorListeners(h4, 'Host4', pageErrors, consoleErrors);
      await h4.goto(url);

      await h4.getByPlaceholder('e.g. Alex').fill('Alice');
      await h4.getByRole('button', { name: 'Create Table (Host)' }).click();
      await h4.getByPlaceholder('Add local player on Host phone...').fill('Bob');
      await h4.getByRole('button', { name: '+ Add' }).click();
      await h4.locator('summary', { hasText: 'Token values & round settings' }).click();
      await h4.getByLabel(/Token values/).fill('5');
      await h4.getByRole('button', { name: 'Apply' }).click();
      await h4.getByRole('button', { name: /Start Game 1 \(2 Players\)/ }).click();
      await h4.getByRole('button', { name: 'Number Line' }).click();

      // Only 1 estimate submitted (tests 1-estimate Number Line!)
      await h4.getByRole('button', { name: /Alice/ }).click();
      await h4.getByRole('button', { name: /I am Alice/ }).click();
      await h4.getByPlaceholder(/384,400/).fill('100');
      await h4.getByRole('button', { name: 'Lock In Estimate' }).click();
      await h4.getByRole('button', { name: 'Reveal Number Line' }).click();
      await h4.getByText('< 100').waitFor();
      await h4.getByText('> 100').waitFor();
      await h4.getByRole('button', { name: 'Open Betting' }).click();

      for (const name of ['Alice', 'Bob']) {
        await h4.getByRole('button', { name: new RegExp(name) }).click();
        await h4.getByRole('button', { name: new RegExp(`I am ${name}`) }).click();
        await h4.getByRole('button', { name: /> 100/ }).click();
        await h4.getByRole('button', { name: 'Token 5' }).click();
        await h4.getByRole('button', { name: 'Lock In Bet (5)' }).click();
      }
      await h4.getByPlaceholder(/384,400/).fill('200');
      await h4.getByRole('button', { name: 'Reveal Answers & Score' }).click();
      await h4.getByRole('button', { name: 'Final Standings' }).click();
      await h4.getByText('🏆 Final Standings').waitFor();
      const rankOnes = await h4.locator('.player-row.outcome-win', { hasText: '#1' }).count();
      assert.equal(rankOnes, 2, 'Both tied winners must display #1 with winner styling');
      console.log('PASS [4] 1-round 1-estimate Number Line -> Final Standings tie (#1 / #1)');

      await h4Ctx.close();

      // -----------------------------------------------------------------------
      // Scenario 5: Table Display Only (iPad viewport) + Native-Camera Deep-Link QRs
      // -----------------------------------------------------------------------
      const h5Ctx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
      const p5Ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const h5 = await h5Ctx.newPage();
      const p5 = await p5Ctx.newPage();
      attachErrorListeners(h5, 'Host5', pageErrors, consoleErrors);
      attachErrorListeners(p5, 'Player5', pageErrors, consoleErrors);

      await h5.goto(url);
      await h5.getByRole('button', { name: 'Launch Table Display' }).click();
      const r5 = (await h5.locator('.room-code').textContent()).trim();
      await h5.getByText('Players at Table (0)').waitFor();
      assert.equal(
        await h5.getByRole('button', { name: /Start Game 1 \(0 Players\)/ }).isDisabled(),
        true,
        'Start Game must stay disabled with 0 players in Table Display mode',
      );
      assert.equal(
        await h5.getByPlaceholder('Add local player on Host phone...').count(),
        0,
        'Local seat form must not render in Table Display mode',
      );

      // Enlarge inline Join QR URL and open directly in fresh Player tab
      await h5.getByText('Join QR #1 · 1 Phone at a Time').waitFor({ timeout: 10000 });
      await h5.getByRole('button', { name: 'Enlarge QR' }).click();
      await h5.locator('dialog[open] textarea[readonly]').waitFor({ state: 'attached' });
      const offerUrl5 = await readRawQrCode(h5);
      assert.ok(
        offerUrl5.startsWith(`${url}#r=${r5}&w=W1:`),
        `Expected deep-link Offer URL for ${r5}, got: ${offerUrl5.slice(0, 80)}`,
      );
      assert.ok(
        offerUrl5.length < 600,
        `Deep-link Offer URL should stay compact (<600 chars), got ${offerUrl5.length}`,
      );
      await closeOpenDialog(h5);

      await p5.goto(offerUrl5);
      await p5.getByRole('button', { name: /Join Table \(Show Return QR\)/ }).waitFor({ timeout: 5000 });
      assert.equal(
        await p5.evaluate(() => window.location.hash),
        '',
        'App must clear invite hash after consuming it',
      );
      assert.equal(await p5.getByPlaceholder('e.g. K7M2P9').inputValue(), r5);

      await p5.getByPlaceholder('Player 1 name').fill('Dana');
      await p5.getByRole('button', { name: /Join Table \(Show Return QR\)/ }).click();
      await p5.locator('dialog[open] h2', { hasText: 'Show Return QR to Host' }).waitFor();
      const return5 = await readRawQrCode(p5);
      assert.ok(return5.startsWith('C1:'), 'Expected C1: combined Return QR');

      await h5.getByRole('button', { name: /Scan Player's Return QR/ }).click();
      await pasteQrCode(h5, return5);

      await p5.getByText('Live Wi-Fi Connected').waitFor({ timeout: 10000 });
      await h5.getByText(/Dana connected over Live Wi-Fi!/).waitFor({ timeout: 10000 });

      // Configure 1-round game to test multi-game persistent Table Leaderboard
      await h5.locator('summary', { hasText: 'Token values & round settings' }).click();
      await h5.getByLabel(/Token values/).fill('5');
      await h5.getByRole('button', { name: 'Apply' }).click();

      // Start Game 1 & verify side-by-side Live Scoreboard and absence of Take Over / local seat controls
      await h5.getByRole('button', { name: /Start Game 1 \(1 Player\)/ }).click();
      await h5.getByRole('complementary', { name: 'Live Scoreboard' }).waitFor();
      await h5.getByRole('button', { name: 'Seats & Sync' }).click();
      assert.equal(await h5.getByRole('button', { name: 'Take Over' }).count(), 0);
      assert.equal(await h5.getByPlaceholder('Player name').count(), 0);
      await h5.getByRole('button', { name: 'Close' }).click();

      // Play Game 1 (1 round) -> Final Standings + Table Leaderboard (1 game)
      await h5.getByRole('button', { name: 'True / False' }).click();
      await p5.getByRole('button', { name: 'True' }).waitFor({ timeout: 5000 });
      await p5.getByRole('button', { name: 'True' }).click();
      await p5.getByRole('button', { name: 'Token 5' }).click();
      await p5.getByRole('button', { name: 'Lock In Bet (5)' }).click();
      await h5
        .getByRole('complementary', { name: 'Live Scoreboard' })
        .getByText(/True · 🔒/)
        .waitFor({ timeout: 5000 });

      const h5Reveal = h5.getByText('Ready to reveal? Enter card answer:').locator('..');
      await h5Reveal.getByRole('button', { name: 'True' }).click();
      await h5Reveal.getByRole('button', { name: 'Reveal Answers & Score' }).click();
      await p5.getByText('KEEP +5').waitFor({ timeout: 5000 });
      await h5.getByRole('button', { name: 'Final Standings' }).click();
      await h5.getByText('Table Leaderboard').waitFor({ timeout: 5000 });

      // Play Game 2 (keeping Dana connected over Live Wi-Fi!) -> tokens reset automatically
      await h5.getByRole('button', { name: 'Play Game 2 (Keep Players)' }).click();
      await h5.getByText('Game 2').first().waitFor({ timeout: 5000 });
      await h5.getByRole('button', { name: 'True / False' }).click();
      await p5.getByText('Game 2').waitFor({ timeout: 5000 });
      await p5.getByRole('button', { name: 'False' }).click();
      await p5.getByRole('button', { name: 'Token 5' }).click();
      await p5.getByRole('button', { name: 'Lock In Bet (5)' }).click();
      await h5
        .getByRole('complementary', { name: 'Live Scoreboard' })
        .getByText(/False · 🔒/)
        .waitFor({ timeout: 5000 });
      const h5Reveal2 = h5.getByText('Ready to reveal? Enter card answer:').locator('..');
      await h5Reveal2.getByRole('button', { name: 'False' }).click();
      await h5Reveal2.getByRole('button', { name: 'Reveal Answers & Score' }).click();
      await h5.getByRole('button', { name: 'Final Standings' }).click();
      await h5.getByText('2 games').waitFor({ timeout: 5000 });
      await h5.getByText('10 total pts').waitFor({ timeout: 5000 });

      // Diagnostics modal records real WebRTC telemetry
      await h5.getByRole('button', { name: 'Open Diagnostics' }).click();
      await h5.getByText('Diagnostics & Bug Report').waitFor();
      await h5.locator('dialog[open] summary', { hasText: 'View Event Log' }).click();
      await h5.getByText(/webrtc:offer:ready/).first().waitFor({ timeout: 5000 });
      await h5.locator('dialog[open] button[aria-label="Close"]').click();

      // Also verify How to Play guide opens cleanly
      await h5.getByRole('button', { name: 'How to Play' }).click();
      await h5.getByText('How Confidence Board Works').waitFor();
      await h5.getByRole('button', { name: 'Got it' }).click();

      // Assert zero horizontal overflow on iPad landscape (1024x768) and narrow mobile (390x844)
      const overflowLandscape = await h5.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      assert.equal(overflowLandscape, false, 'Table Display must not overflow horizontally at 1024x768');
      await h5.setViewportSize({ width: 390, height: 844 });
      const overflowMobile = await h5.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      assert.equal(overflowMobile, false, 'Table Display must not overflow horizontally at 390x844');
      console.log(`PASS [5] Table Display Only + 1-QR C1 join + 2-game Table Leaderboard + Diagnostics (${offerUrl5.length} chars)`);

      await h5Ctx.close();
      await p5Ctx.close();

      // ------------------------------------------------------------------
      // [6] 2-Phone Simultaneous Live Wi-Fi Join, Refresh QR & Betting
      // ------------------------------------------------------------------
      const h6Ctx = await browser.newContext();
      const p6aCtx = await browser.newContext();
      const p6bCtx = await browser.newContext();
      const h6 = await h6Ctx.newPage();
      const p6a = await p6aCtx.newPage();
      const p6b = await p6bCtx.newPage();
      attachErrorListeners(h6, 'Host6', pageErrors, consoleErrors);
      attachErrorListeners(p6a, 'Phone6A', pageErrors, consoleErrors);
      attachErrorListeners(p6b, 'Phone6B', pageErrors, consoleErrors);

      await h6.goto(url);
      await h6.getByPlaceholder('e.g. Alex').fill('Host6');
      await h6.getByRole('button', { name: 'Create Table (Host)' }).click();
      await h6.getByText('Join QR #1 · 1 Phone at a Time').waitFor({ timeout: 10000 });

      await h6.getByRole('button', { name: 'Enlarge QR' }).click();
      await h6.locator('dialog[open] textarea[readonly]').waitFor({ state: 'attached' });
      const offer6a = await readRawQrCode(h6);
      await closeOpenDialog(h6);

      await p6a.goto(offer6a);
      await p6a.getByPlaceholder('Player 1 name').fill('Alice');
      await p6a.getByRole('button', { name: /Join Table \(Show Return QR\)/ }).click();
      await p6a.locator('dialog[open] h2', { hasText: 'Show Return QR to Host' }).waitFor();
      const ret6a = await readRawQrCode(p6a);
      await h6.getByRole('button', { name: /Scan Player's Return QR/ }).click();
      await pasteQrCode(h6, ret6a);
      await p6a.getByText('Live Wi-Fi Connected').waitFor({ timeout: 10000 });
      await h6.getByText('Join QR #2 · 1 Phone at a Time').waitFor({ timeout: 10000 });

      await h6.getByRole('button', { name: 'Enlarge QR' }).click();
      await h6.locator('dialog[open] textarea[readonly]').waitFor({ state: 'attached' });
      const offer6b = await readRawQrCode(h6);
      await closeOpenDialog(h6);
      assert.notEqual(offer6a, offer6b, 'Second phone must receive a fresh Offer QR');

      await p6b.goto(offer6b);
      await p6b.getByPlaceholder('Player 1 name').fill('Bob');
      await p6b.getByRole('button', { name: /Join Table \(Show Return QR\)/ }).click();
      await p6b.locator('dialog[open] h2', { hasText: 'Show Return QR to Host' }).waitFor();
      const ret6b = await readRawQrCode(p6b);
      await h6.getByRole('button', { name: /Scan Player's Return QR/ }).click();
      await pasteQrCode(h6, ret6b);
      await p6b.getByText('Live Wi-Fi Connected').waitFor({ timeout: 10000 });
      await h6.getByText('Join QR #3 · 1 Phone at a Time').waitFor({ timeout: 10000 });

      // Refresh QR while both connected must keep BOTH phones live
      await h6.getByRole('button', { name: 'Refresh QR' }).click();
      await h6.getByText('Join QR #4 · 1 Phone at a Time').waitFor({ timeout: 10000 });
      await p6a.getByText('Live Wi-Fi Connected').waitFor({ timeout: 5000 });
      await p6b.getByText('Live Wi-Fi Connected').waitFor({ timeout: 5000 });

      // Bidirectional live profile editing over WebRTC:
      // 1) Alice renames to Alicia + picks an unused swatch -> Host updates live
      await p6a.getByRole('button', { name: 'Edit name and color' }).click();
      await p6a.getByLabel('Player name').fill('Alicia');
      const freeAliceSwatch = p6a.locator('.swatch:not([disabled]):not(.selected)').first();
      const chosenAliceColor = await freeAliceSwatch.evaluate((el) => getComputedStyle(el).backgroundColor);
      await freeAliceSwatch.click();
      await p6a.getByRole('button', { name: 'Save' }).click();
      await h6.getByText('Alicia', { exact: true }).waitFor({ timeout: 5000 });
      const hostAliceDot = await h6
        .locator('.player-row', { hasText: 'Alicia' })
        .locator('.seat-dot')
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      assert.equal(hostAliceDot, chosenAliceColor, 'Host must show Alice updated color live');

      // 2) Host edits Bob -> Bobby + picks an unused swatch -> Bob's phone updates live
      await h6.getByRole('button', { name: 'Edit Bob name and color' }).click();
      await h6.getByLabel('Player name').fill('Bobby');
      const freeBobSwatch = h6.locator('form .swatch:not([disabled]):not(.selected)').first();
      const chosenBobColor = await freeBobSwatch.evaluate((el) => getComputedStyle(el).backgroundColor);
      await freeBobSwatch.click();
      await h6.getByRole('button', { name: 'Save' }).click();
      await h6.getByText('Bobby', { exact: true }).waitFor({ timeout: 5000 });
      await p6b.locator('.pill', { hasText: 'Bobby' }).waitFor({ timeout: 5000 });
      const bobPhoneDot = await p6b
        .locator('.pill', { hasText: 'Bobby' })
        .locator('.seat-dot')
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      assert.equal(bobPhoneDot, chosenBobColor, 'Bob phone must show Host updated color live');

      // Play round 1 with BOTH phones connected over Live Wi-Fi
      await h6.getByRole('button', { name: /Start Game 1 \(3 Players\)/ }).click();
      await h6.getByRole('button', { name: 'True / False' }).click();
      await p6a.getByRole('button', { name: 'True' }).waitFor({ timeout: 5000 });
      await p6b.getByRole('button', { name: 'False' }).waitFor({ timeout: 5000 });
      await p6a.getByRole('button', { name: 'True' }).click();
      await p6a.getByRole('button', { name: 'Token 5' }).click();
      await p6a.getByRole('button', { name: 'Lock In Bet (5)' }).click();
      // Privacy shield hides Alice's token amount on her always-on phone immediately after locking
      await p6a.getByText(/Confidence token:/).waitFor({ timeout: 5000 });
      await p6b.getByRole('button', { name: 'False' }).click();
      await p6b.getByRole('button', { name: 'Token 6' }).click();
      await p6b.getByRole('button', { name: 'Lock In Bet (6)' }).click();
      await p6b.getByText(/Confidence token:/).waitFor({ timeout: 5000 });
      await h6.getByText('2/3 locked').waitFor({ timeout: 5000 });
      await h6.getByText(/True · 🔒/).waitFor({ timeout: 5000 });
      await h6.getByText(/False · 🔒/).waitFor({ timeout: 5000 });
      const h6Reveal = h6.getByText('Ready to reveal? Enter card answer:').locator('..');
      await h6Reveal.getByRole('button', { name: 'True' }).click();
      await h6Reveal.getByRole('button', { name: 'Reveal Answers & Score' }).click();
      await p6a.getByText('KEEP +5').waitFor({ timeout: 5000 });
      await p6b.getByText('DISCARD 6').waitFor({ timeout: 5000 });
      console.log('PASS [6] 2-phone simultaneous Live Wi-Fi join, Refresh QR, and live betting');

      await h6Ctx.close();
      await p6aCtx.close();
      await p6bCtx.close();

      assert.equal(pageErrors.length, 0, `Uncaught page errors: ${pageErrors.join(' | ')}`);
      assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join(' | ')}`);
      console.log('ALL CHROMIUM E2E SCENARIOS PASSED');
    } finally {
      if (browser) await browser.close();
    }
  } finally {
    process.removeListener('SIGINT', onSig);
    process.removeListener('SIGTERM', onSig);
    await stopServer(server);
  }
}

run().catch((err) => {
  console.error('E2E FAILED:', err);
  process.exit(1);
});

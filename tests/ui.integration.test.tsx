import { StrictMode } from 'react';
import { act, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import {
  addHostLocalPlayer,
  applyClientRpc,
  buildHostSnapshot,
  createDisplayOnlyRoom,
  createInitialRoom,
  startGame,
} from '../src/engine/reducer';
import { encodeRpcQr } from '../src/protocol/qrCodec';
import { buildOfferQrLink, buildSyncQrLink } from '../src/protocol/qrLink';
import { compressSdp } from '../src/protocol/sdpCodec';
import { saveHostState, savePlayerSession } from '../src/protocol/storage';
import { PlayerController, createDefaultPlayerSession } from '../src/session/playerController';
import * as sessionHooks from '../src/session/hooks';
import { HostController } from '../src/session/hostController';
import { HostView } from '../src/ui/HostView';
import { PlayerView } from '../src/ui/PlayerView';
import { QrScanModal } from '../src/ui/QrModal';
import { AlertBanner } from '../src/ui/shared/AlertBanner';
import { DiagnosticsModal } from '../src/ui/shared/DiagnosticsModal';
import { useWakeLock } from '../src/ui/shared/useWakeLock';
import {
  clearDiagnostics,
  classifyConnectionFailure,
  logDiag,
  recordDiagnosis,
} from '../src/protocol/diagnostics';

const SAMPLE_OFFER_SDP = [
  'v=0',
  'o=- 123456789 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:AbCd1234',
  'a=ice-pwd:EfGh5678IjKl9012MnOp3456',
  'a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=candidate:1 1 udp 2122260223 192.168.1.42 54321 typ host',
  'a=end-of-candidates',
].join('\r\n') + '\r\n';

describe('UI integration flows', () => {
  it('runs Host full True/False round with Friendship Override and commits score', async () => {
    const user = userEvent.setup();
    render(<App />);
    // Verify plain-language copy (no QR-RPC jargon)
    expect(screen.queryByText(/QR-RPC/)).not.toBeInTheDocument();

    await user.type(screen.getByPlaceholderText('e.g. Alex'), 'Alice');
    await user.click(screen.getByRole('button', { name: 'Create Table (Host)' }));

    // Lobby: add local seat Bob and start
    await user.type(screen.getByPlaceholderText('Add local player on Host phone...'), 'Bob');
    await user.click(screen.getByRole('button', { name: '+ Add' }));
    await user.click(screen.getByRole('button', { name: /Start Game 1 \(2 Players\)/ }));

    // Round 1 mode select
    await user.click(screen.getByRole('button', { name: 'True / False' }));

    // Multi-seat privacy curtain for Alice
    await user.click(screen.getByRole('button', { name: /Alice/ }));
    expect(screen.getByText('Pass phone to Alice')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /I am Alice/ }));
    const aliceTray = screen.getByRole('button', { name: 'Lock In Bet' }).closest<HTMLElement>('.card')!;
    await user.click(within(aliceTray).getByRole('button', { name: 'True' }));
    await user.click(within(aliceTray).getByRole('button', { name: 'Token 10' }));
    await user.click(within(aliceTray).getByRole('button', { name: 'Lock In Bet (10)' }));

    // Multi-seat privacy curtain for Bob
    await user.click(screen.getByRole('button', { name: /Bob/ }));
    await user.click(screen.getByRole('button', { name: /I am Bob/ }));
    const bobTray = screen.getByRole('button', { name: 'Lock In Bet' }).closest<HTMLElement>('.card')!;
    await user.click(within(bobTray).getByRole('button', { name: 'False' }));
    await user.click(within(bobTray).getByRole('button', { name: 'Token 5' }));
    await user.click(within(bobTray).getByRole('button', { name: 'Lock In Bet (5)' }));

    // Host verifies masked checklist shows 2/2 locked
    expect(screen.getByText('2/2 locked')).toBeInTheDocument();

    // Host enters card answer TRUE and reveals
    const revealCard = screen.getByText('Ready to reveal? Enter card answer:').closest<HTMLElement>('.card')!;
    await user.click(within(revealCard).getByRole('button', { name: 'True' }));
    await user.click(within(revealCard).getByRole('button', { name: 'Reveal Answers & Score' }));

    expect(screen.getByText('KEEP +10')).toBeInTheDocument();
    expect(screen.getByText('DISCARD 5')).toBeInTheDocument();

    // Apply Friendship Override for Bob
    const overrideButtons = screen.getAllByRole('button', { name: 'Override' });
    await user.click(overrideButtons[1]!);
    expect(screen.getByText(/Friendship Override active/)).toBeInTheDocument();
    expect(screen.getByText('KEEP +5')).toBeInTheDocument();

    // Commit and advance to Round 2
    await user.click(screen.getByRole('button', { name: 'Commit & Next Round' }));
    expect(screen.getByText('Round 2: Pick Question Mode')).toBeInTheDocument();
  });

  it('supports shared Player phone (2 seats) privacy curtain and emits single batched QR', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: 'Join Existing Room' }));
    await user.type(screen.getByPlaceholderText('e.g. K7M2P9'), 'ABC123');
    await user.type(screen.getByPlaceholderText('Player 1 name'), 'Bob');
    await user.click(screen.getByRole('button', { name: '+ Share Phone' }));
    await user.type(screen.getByPlaceholderText('Player 2 name'), 'Carol');

    // Join via Offline QR -> shows Return QR
    await user.click(screen.getByRole('button', { name: /Join Table \(Offline QR\)/ }));
    const joinDialog = screen.getByRole('dialog');
    expect(within(joinDialog).getByText('Show Return QR to Host')).toBeInTheDocument();
    await user.click(within(joinDialog).getAllByRole('button', { name: 'Close' })[0]!);

    // Re-show Join QR button is STILL preserved after closing Join QR!
    expect(screen.getByRole('button', { name: 'Show Last Locked-In QR Again' })).toBeInTheDocument();

    // Complete Bob behind curtain
    await user.click(screen.getByRole('button', { name: /Bob/ }));
    await user.click(screen.getByRole('button', { name: /I am Bob/ }));
    await user.click(screen.getByRole('button', { name: 'True' }));
    await user.click(screen.getByRole('button', { name: 'Token 9' }));
    await user.click(screen.getByRole('button', { name: 'Lock In Bet (9)' }));

    // Complete Carol behind curtain -> automatically opens Batched Bets (2 seats) QR
    await user.click(screen.getByRole('button', { name: /Carol/ }));
    await user.click(screen.getByRole('button', { name: /I am Carol/ }));
    await user.click(screen.getByRole('button', { name: 'False' }));
    await user.click(screen.getByRole('button', { name: 'Token 4' }));
    await user.click(screen.getByRole('button', { name: 'Lock In Bet (4)' }));

    expect(screen.getByText('Batched Bets (2 seats)')).toBeInTheDocument();
  });

  it('surfaces Reconnect Wi-Fi button when resuming a saved WebRTC player session', async () => {
    const user = userEvent.setup();
    let hostState = createInitialRoom('Alice');
    const session = createDefaultPlayerSession();
    session.roomId = hostState.roomId;
    session.transport = 'webrtc';
    session.joined = true;
    session.seats[0]!.name = 'Bob';
    hostState = applyClientRpc(hostState, {
      v: 1,
      roomId: hostState.roomId,
      deviceId: session.deviceId,
      seq: 1,
      authToken: session.authToken,
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob',
      players: [{ id: session.seats[0]!.id, name: 'Bob', color: session.seats[0]!.color }],
    }).state;
    hostState = startGame(hostState);
    session.snapshot = buildHostSnapshot(hostState);
    savePlayerSession(session);

    render(<App />);
    expect(screen.getByText('Resume Saved Session')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Resume' }));

    expect(screen.getByRole('button', { name: 'Reconnect Wi-Fi' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use Offline QR' })).toBeInTheDocument();
  });

  it('guards empty 0-bet reveal on Host and allows mid-game local seat add without crashing', async () => {
    const user = userEvent.setup();
    let host = createInitialRoom('Alice');
    host = addHostLocalPlayer(host, 'Bob');
    host = startGame(host);
    saveHostState(host);

    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Resume' }));
    await user.click(screen.getByRole('button', { name: 'True / False' }));

    const revealCard = screen.getByText('Ready to reveal? Enter card answer:').closest<HTMLElement>('.card')!;
    await user.click(within(revealCard).getByRole('button', { name: 'True' }));
    await user.click(within(revealCard).getByRole('button', { name: 'Reveal Answers & Score' }));

    expect(screen.getByText(/No players have locked in a bet yet/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('0/2 locked')).toBeInTheDocument();

    // Actually add a local seat mid-game via Seats & Sync drawer
    await user.click(screen.getByRole('button', { name: 'Seats & Sync' }));
    await user.type(screen.getByPlaceholderText('Player name'), 'Carol');
    await user.click(screen.getByRole('button', { name: '+ Add' }));
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByText('0/3 locked')).toBeInTheDocument();
  });

  it('stays fully interactive under React 19 StrictMode double-effect mounting', async () => {
    const user = userEvent.setup();
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );

    await user.type(screen.getByPlaceholderText('e.g. Alex'), 'Alice');
    await user.click(screen.getByRole('button', { name: 'Create Table (Host)' }));
    await user.type(screen.getByPlaceholderText('Add local player on Host phone...'), 'Bob');
    await user.click(screen.getByRole('button', { name: '+ Add' }));
    expect(screen.getByText('Players at Table (2)')).toBeInTheDocument();
  });

  it('shows corrupt storage recovery notice and supports QrScanModal accessible paste fallback', async () => {
    const user = userEvent.setup();
    localStorage.setItem('cb_host_state_v1', '{broken-json');
    render(<App />);
    expect(screen.getByText(/corrupted saved session was cleared/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Dismiss message' }));
    expect(screen.queryByText(/corrupted saved session/i)).not.toBeInTheDocument();

    render(
      <QrScanModal
        open={true}
        title="Scan Test QR"
        onScan={(raw) => (raw === 'BAD' ? 'Rejected code' : null)}
        onClose={() => {}}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Scan Test QR' });
    await user.type(within(dialog).getByPlaceholderText(/Paste C1/), 'BAD');
    await user.click(within(dialog).getByRole('button', { name: 'Submit Code' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Rejected code');
  });

  it('launches Table Display Only mode with 0 players, no local seats/Take Over, and Wake Lock toggle', async () => {
    const user = userEvent.setup();
    const releaseMock = async () => {};
    const requestMock = async () => ({
      released: false,
      release: releaseMock,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request: requestMock },
    });

    try {
      const firstApp = render(<App />);
      await user.click(screen.getByRole('button', { name: 'Launch Table Display' }));

      expect(screen.getByText('Table Display')).toBeInTheDocument();
      expect(screen.getByText('Players at Table (0)')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Start Game 1 \(0 Players\)/ })).toBeDisabled();
      expect(
        screen.queryByPlaceholderText('Add local player on Host phone...'),
      ).not.toBeInTheDocument();

      const awakeBtn = await screen.findByRole('button', { name: 'Keep Awake: On' });
      expect(awakeBtn).toHaveAttribute('aria-pressed', 'true');
      await user.click(awakeBtn);
      const offBtn = await screen.findByRole('button', { name: 'Keep Awake: Off' });
      expect(offBtn).toHaveAttribute('aria-pressed', 'false');
      await user.click(offBtn);
      expect(await screen.findByRole('button', { name: 'Keep Awake: On' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );

      // Register a remote player and check Seats drawer has NO Take Over & NO Add Local form
      await user.click(screen.getByRole('button', { name: 'Seats & Sync' }));
      expect(screen.queryByRole('button', { name: 'Take Over' })).not.toBeInTheDocument();
      expect(screen.queryByPlaceholderText('Player name')).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'End / Exit Table' }));
      firstApp.unmount();

      // Seed a displayOnly room with 1 remote player and confirm Take Over stays hidden
      let displayRoom = createDisplayOnlyRoom();
      displayRoom = applyClientRpc(displayRoom, {
        v: 1,
        roomId: displayRoom.roomId,
        deviceId: 'd_dana',
        seq: 1,
        authToken: 'secret_dana_1234',
        type: 'JOIN_DEVICE',
        transport: 'qr',
        label: 'Dana',
        players: [{ id: 'p_dana', name: 'Dana', color: '#10b981' }],
      }).state;
      displayRoom = startGame(displayRoom);
      saveHostState(displayRoom);

      render(<App />);
      expect(screen.getByText(`Table Display Room ${displayRoom.roomId}`)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Resume' }));
      expect(screen.getByRole('complementary', { name: 'Live Scoreboard' })).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Seats & Sync' }));
      expect(screen.queryByRole('button', { name: 'Take Over' })).not.toBeInTheDocument();
    } finally {
      Reflect.deleteProperty(navigator, 'wakeLock');
    }
  });

  it('routes native-camera deep-link QR hashes for fresh, same-room returning, and conflicting sessions', async () => {
    const user = userEvent.setup();
    const offerToken = compressSdp({ type: 'offer', sdp: SAMPLE_OFFER_SDP });
    const base = `${window.location.origin}${window.location.pathname}`;

    // 1. Fresh player opens Offer deep link -> Lobby with prefilled room, hash cleared, Generate Answer QR CTA
    const offerLink = buildOfferQrLink('ROOM1A', offerToken, base);
    window.history.replaceState(null, '', offerLink.slice(window.location.origin.length));
    const first = render(<App />);
    expect(window.location.hash).toBe('');
    expect(screen.getByDisplayValue('ROOM1A')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Join Table \(Show Return QR\)/ })).toBeInTheDocument();
    first.unmount();
    localStorage.clear();

    // 2. Fresh player opens Sync deep link -> Lobby with prefilled room
    let host = createInitialRoom('Alice');
    const syncToken = encodeRpcQr(buildHostSnapshot(host));
    const syncLink = buildSyncQrLink(syncToken, base);
    window.history.replaceState(null, '', syncLink.slice(window.location.origin.length));
    const second = render(<App />);
    expect(screen.getByDisplayValue(host.roomId)).toBeInTheDocument();
    expect(screen.getByText(/Synced! Round Lobby/i)).toBeInTheDocument();
    second.unmount();
    localStorage.clear();

    // 3. Returning player for SAME room opens Sync deep link -> asks for 1-tap confirmation (anti rev-poisoning)
    const returning = createDefaultPlayerSession();
    returning.roomId = host.roomId;
    returning.joined = true;
    returning.seats[0]!.name = 'Bob';
    host = applyClientRpc(host, {
      v: 1,
      roomId: host.roomId,
      deviceId: returning.deviceId,
      seq: 1,
      authToken: returning.authToken,
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Bob',
      players: [{ id: returning.seats[0]!.id, name: 'Bob', color: returning.seats[0]!.color }],
    }).state;
    host = startGame(host);
    savePlayerSession(returning);
    const activeSyncLink = buildSyncQrLink(encodeRpcQr(buildHostSnapshot(host)), base);
    window.history.replaceState(null, '', activeSyncLink.slice(window.location.origin.length));
    const third = render(<App />);
    expect(screen.getByText(host.roomId)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Incoming Sync Link' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Apply Sync Link' }));
    expect(screen.getByText(/Synced! Round 1/i)).toBeInTheDocument();
    third.unmount();

    // 4. Returning player opens same-room Offer deep link under StrictMode -> asks for 1-tap confirmation (not auto-aborted)
    const sameRoomOffer = buildOfferQrLink(host.roomId, offerToken, base);
    window.history.replaceState(null, '', sameRoomOffer.slice(window.location.origin.length));
    const fourth = render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    expect(screen.getByRole('region', { name: 'Incoming Wi-Fi Offer' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('region', { name: 'Incoming Wi-Fi Offer' })).not.toBeInTheDocument();
    fourth.unmount();

    // 5. Existing player for DIFFERENT room opens Offer link -> confirmation prompt
    const otherOfferLink = buildOfferQrLink('OTHER9', offerToken, base);
    window.history.replaceState(null, '', otherOfferLink.slice(window.location.origin.length));
    const fifth = render(<App />);
    expect(screen.getByText('Invite link detected for Room OTHER9')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Keep Current Session' }));
    expect(screen.queryByText('Invite link detected for Room OTHER9')).not.toBeInTheDocument();
    expect(screen.getByText('Resume Saved Session')).toBeInTheDocument();

    // Trigger again via hashchange and confirm switch
    await act(async () => {
      window.history.replaceState(null, '', otherOfferLink.slice(window.location.origin.length));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByText('Invite link detected for Room OTHER9')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Switch to Room OTHER9' }));
    expect(screen.getByDisplayValue('OTHER9')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Join Table \(Show Return QR\)/ })).toBeInTheDocument();
    fifth.unmount();

    // 6. Corrupt hash displays role="alert" error banner
    window.history.replaceState(null, '', `${window.location.pathname}#r=BADROOM&w=W1:NOTVALID`);
    const sixth = render(<App />);
    expect(screen.getByRole('alert')).toHaveTextContent(/Offer|Invalid|Corrupt/i);
    sixth.unmount();
    localStorage.clear();

    // 7. Unjoined player joins in-place inside PlayerView, then hashchange for another room -> confirmation prompt!
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Join Existing Room' }));
    await user.type(screen.getByPlaceholderText('e.g. K7M2P9'), 'AAA111');
    await user.click(screen.getByRole('button', { name: /Join Table \(Offline QR\)/ }));
    const joinModal = screen.getByRole('dialog');
    await user.click(within(joinModal).getAllByRole('button', { name: 'Close' })[0]!);
    await act(async () => {
      window.history.replaceState(null, '', otherOfferLink.slice(window.location.origin.length));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByText('Invite link detected for Room OTHER9')).toBeInTheDocument();
  });

  it('opens How to Play guide and Diagnostics modal with GitHub bug report link, and remembers Host defaults', async () => {
    const user = userEvent.setup();
    const first = render(<App />);

    await user.click(screen.getByRole('button', { name: 'How to Play' }));
    expect(screen.getByText('How Confidence Board Works')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Got it' }));

    await user.click(screen.getByRole('button', { name: 'Open Diagnostics' }));
    expect(screen.getByText('Diagnostics & Bug Report')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open GitHub Issue/ })).toHaveAttribute(
      'href',
      expect.stringContaining('github.com/pgrm/confidence-board/issues/new'),
    );
    await user.click(screen.getAllByRole('button', { name: 'Close' })[0]!);

    await user.type(screen.getByPlaceholderText('e.g. Alex'), 'SavedAlex');
    await user.click(screen.getByRole('button', { name: 'Create Table (Host)' }));
    first.unmount();

    render(<App />);
    expect(screen.getByPlaceholderText('e.g. Alex')).toHaveValue('SavedAlex');
  });

  it('passes live edited player Table Code to DiagnosticsModal', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: 'Join Existing Room' }));
    await user.type(screen.getByPlaceholderText('e.g. K7M2P9'), 'LIVE42');
    await user.click(screen.getByRole('button', { name: 'Open Diagnostics' }));

    const hadClipboard = Object.prototype.hasOwnProperty.call(navigator, 'clipboard');
    const origClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    try {
      await user.click(screen.getByRole('button', { name: 'Copy Report' }));
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining('Table: LIVE42'));
    } finally {
      if (hadClipboard && origClipboardDesc) {
        Object.defineProperty(navigator, 'clipboard', origClipboardDesc);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it('shows Back in Table Lobby card for joined players with lobby snapshot and hides bet tray', async () => {
    const user = userEvent.setup();
    let host = createInitialRoom('Alice');
    const sess = createDefaultPlayerSession();
    sess.roomId = host.roomId;
    sess.joined = true;
    sess.seats = [{ id: 'p_bob', name: 'Bob', color: '#f97316' }];
    host = applyClientRpc(host, {
      v: 1,
      roomId: host.roomId,
      deviceId: sess.deviceId,
      seq: 1,
      authToken: sess.authToken,
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Bob Phone',
      players: [{ id: 'p_bob', name: 'Bob', color: '#f97316' }],
    }).state;
    sess.snapshot = buildHostSnapshot(host);
    sess.manualOverrideActive = false;
    sess.manualPhase = 'bet';
    savePlayerSession(sess);

    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Resume' }));
    expect(screen.getByText('Back in Table Lobby')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Lock In Bet/ })).not.toBeInTheDocument();

    // Using manual controls restores the bet tray for Offline QR players
    await user.click(screen.getByRole('button', { name: /Advance Local Round Counter/ }));
    expect(screen.queryByText('Back in Table Lobby')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Lock In Bet/ })).toBeInTheDocument();
  });

  it('keeps DiagnosticsModal event log open after clipboard failure timeout', async () => {
    vi.useFakeTimers();
    const hadClipboard = Object.prototype.hasOwnProperty.call(navigator, 'clipboard');
    const origClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    try {
      const writeText = vi.fn().mockRejectedValue(new Error('denied'));
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      });
      const { container } = render(<DiagnosticsModal open onClose={() => {}} />);
      const details = container.querySelector('details')!;
      expect(details.open).toBe(false);

      await act(async () => {
        screen.getByRole('button', { name: 'Copy Report' }).click();
        await Promise.resolve();
      });
      expect(details.open).toBe(true);
      expect(screen.getByRole('button', { name: /Copy failed/ })).toBeInTheDocument();

      await act(async () => {
        vi.advanceTimersByTime(3000);
      });
      expect(details.open).toBe(true);
    } finally {
      if (hadClipboard && origClipboardDesc) {
        Object.defineProperty(navigator, 'clipboard', origClipboardDesc);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
      vi.useRealTimers();
    }
  });

  it('serializes useWakeLock retry after finally clears inFlightRef', async () => {
    type Deferred = {
      promise: Promise<{
        released: boolean;
        release: () => Promise<void>;
        addEventListener: () => void;
        removeEventListener: () => void;
      }>;
      resolve: (s: {
        released: boolean;
        release: () => Promise<void>;
        addEventListener: () => void;
        removeEventListener: () => void;
      }) => void;
      reject: (e: Error) => void;
    };
    const makeDeferred = (): Deferred => {
      let resolve!: Deferred['resolve'];
      let reject!: Deferred['reject'];
      const promise = new Promise<Awaited<Deferred['promise']>>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };
    const makeSentinel = () => {
      const s = {
        released: false,
        release: vi.fn(async () => {
          s.released = true;
        }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      return s;
    };

    const hadWakeLock = Object.prototype.hasOwnProperty.call(navigator, 'wakeLock');
    const origWakeLockDesc = Object.getOwnPropertyDescriptor(navigator, 'wakeLock');
    const requests: Deferred[] = [];
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: {
        request: vi.fn(() => {
          const d = makeDeferred();
          requests.push(d);
          return d.promise;
        }),
      },
    });
    try {
      const { result } = renderHook(() => useWakeLock(true));
      // Enable -> disable -> re-enable while first request is pending
      act(() => result.current.toggle());
      act(() => result.current.toggle());
      act(() => result.current.toggle());
      expect(requests).toHaveLength(1);

      // Reject first request; retry must hold inFlightRef so visibilitychange cannot spawn a 3rd call
      await act(async () => {
        requests[0]!.reject(new Error('transient'));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(requests).toHaveLength(2);

      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(requests).toHaveLength(2);

      const s2 = makeSentinel();
      await act(async () => {
        requests[1]!.resolve(s2);
        await Promise.resolve();
      });
      act(() => result.current.toggle());
      expect(s2.release).toHaveBeenCalledTimes(1);
    } finally {
      if (hadWakeLock && origWakeLockDesc) {
        Object.defineProperty(navigator, 'wakeLock', origWakeLockDesc);
      } else {
        delete (navigator as { wakeLock?: unknown }).wakeLock;
      }
    }
  });

  it('plays 2 games on Host, renders TableLeaderboardCard, exercises Back to Table Lobby, and 2-step End Table', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.type(screen.getByPlaceholderText('e.g. Alex'), 'Alice');
    await user.click(screen.getByRole('button', { name: 'Create Table (Host)' }));

    // Add a second local player and configure 1-round token set
    await user.type(screen.getByPlaceholderText('Add local player on Host phone...'), 'Bob');
    await user.click(screen.getByRole('button', { name: '+ Add' }));
    await user.click(screen.getByText('Token values & round settings'));
    const tokenInput = screen.getByLabelText(/Token values/);
    await user.clear(tokenInput);
    await user.type(tokenInput, '5');
    await user.click(screen.getByRole('button', { name: 'Apply' }));

    // Remove and re-add Bob in lobby
    await user.click(screen.getByRole('button', { name: 'Remove Bob' }));
    expect(screen.queryByText('Bob')).not.toBeInTheDocument();
    await user.type(screen.getByPlaceholderText('Add local player on Host phone...'), 'Bob');
    await user.click(screen.getByRole('button', { name: '+ Add' }));

    // Play Game 1 (Alice wins 5 vs 0)
    await user.click(screen.getByRole('button', { name: /Start Game 1 \(2 Players\)/ }));
    await user.click(screen.getByRole('button', { name: 'True / False' }));
    await user.click(screen.getByRole('button', { name: /Alice/ }));
    await user.click(screen.getByRole('button', { name: /I am Alice/ }));
    const g1a = screen.getByRole('button', { name: 'Lock In Bet' }).closest<HTMLElement>('.card')!;
    await user.click(within(g1a).getByRole('button', { name: 'True' }));
    await user.click(within(g1a).getByRole('button', { name: 'Token 5' }));
    await user.click(within(g1a).getByRole('button', { name: 'Lock In Bet (5)' }));
    await user.click(screen.getByRole('button', { name: /Bob/ }));
    await user.click(screen.getByRole('button', { name: /I am Bob/ }));
    const g1b = screen.getByRole('button', { name: 'Lock In Bet' }).closest<HTMLElement>('.card')!;
    await user.click(within(g1b).getByRole('button', { name: 'False' }));
    await user.click(within(g1b).getByRole('button', { name: 'Token 5' }));
    await user.click(within(g1b).getByRole('button', { name: 'Lock In Bet (5)' }));

    const revealSection = screen.getByText('Ready to reveal? Enter card answer:').closest<HTMLElement>('.card')!;
    await user.click(within(revealSection).getByRole('button', { name: 'True' }));
    await user.click(within(revealSection).getByRole('button', { name: 'Reveal Answers & Score' }));
    await user.click(screen.getByRole('button', { name: 'Final Standings' }));

    // Round history + Table Leaderboard visible
    await user.click(screen.getByText('Round history (1 rounds)'));
    expect(screen.getByText(/R1 · True \/ False/)).toBeInTheDocument();
    expect(screen.getByText('Table Leaderboard')).toBeInTheDocument();
    expect(screen.getByText('1 game')).toBeInTheDocument();
    await user.click(screen.getByText('Past games at this table (1)'));
    expect(screen.getByText(/Winner: Alice/)).toBeInTheDocument();

    // Play Game 2 (Keep Players) -> Bob wins 5 vs 0 -> 2-game leaderboard
    await user.click(screen.getByRole('button', { name: 'Play Game 2 (Keep Players)' }));
    await user.click(screen.getByRole('button', { name: 'True / False' }));
    await user.click(screen.getByRole('button', { name: /Alice/ }));
    await user.click(screen.getByRole('button', { name: /I am Alice/ }));
    const g2a = screen.getByRole('button', { name: 'Lock In Bet' }).closest<HTMLElement>('.card')!;
    await user.click(within(g2a).getByRole('button', { name: 'False' }));
    await user.click(within(g2a).getByRole('button', { name: 'Token 5' }));
    await user.click(within(g2a).getByRole('button', { name: 'Lock In Bet (5)' }));
    await user.click(screen.getByRole('button', { name: /Bob/ }));
    await user.click(screen.getByRole('button', { name: /I am Bob/ }));
    const g2b = screen.getByRole('button', { name: 'Lock In Bet' }).closest<HTMLElement>('.card')!;
    await user.click(within(g2b).getByRole('button', { name: 'True' }));
    await user.click(within(g2b).getByRole('button', { name: 'Token 5' }));
    await user.click(within(g2b).getByRole('button', { name: 'Lock In Bet (5)' }));

    const revealSection2 = screen.getByText('Ready to reveal? Enter card answer:').closest<HTMLElement>('.card')!;
    await user.click(within(revealSection2).getByRole('button', { name: 'True' }));
    await user.click(within(revealSection2).getByRole('button', { name: 'Reveal Answers & Score' }));
    await user.click(screen.getByRole('button', { name: 'Final Standings' }));
    expect(screen.getByText('2 games')).toBeInTheDocument();

    // 2-step End Table: Cancel stays on standings, Confirm End returns Home
    await user.click(screen.getByRole('button', { name: 'End Table' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Table Leaderboard')).toBeInTheDocument();

    // Back to Table Lobby shows Game 3 + Table Leaderboard in lobby
    await user.click(screen.getByRole('button', { name: 'Back to Table Lobby' }));
    expect(screen.getByRole('button', { name: /Start Game 3/ })).toBeInTheDocument();
    expect(screen.getByText('Table Leaderboard')).toBeInTheDocument();

    // Play Game 3 (1 round) and verify 2-step End Table -> Confirm End returns Home
    await user.click(screen.getByRole('button', { name: /Start Game 3/ }));
    await user.click(screen.getByRole('button', { name: 'True / False' }));
    await user.click(screen.getByRole('button', { name: /Alice/ }));
    await user.click(screen.getByRole('button', { name: /I am Alice/ }));
    const g3a = screen.getByRole('button', { name: 'Lock In Bet' }).closest<HTMLElement>('.card')!;
    await user.click(within(g3a).getByRole('button', { name: 'True' }));
    await user.click(within(g3a).getByRole('button', { name: 'Token 5' }));
    await user.click(within(g3a).getByRole('button', { name: 'Lock In Bet (5)' }));
    await user.click(screen.getByRole('button', { name: /Bob/ }));
    await user.click(screen.getByRole('button', { name: /I am Bob/ }));
    const g3b = screen.getByRole('button', { name: 'Lock In Bet' }).closest<HTMLElement>('.card')!;
    await user.click(within(g3b).getByRole('button', { name: 'False' }));
    await user.click(within(g3b).getByRole('button', { name: 'Token 5' }));
    await user.click(within(g3b).getByRole('button', { name: 'Lock In Bet (5)' }));
    const revealSection3 = screen.getByText('Ready to reveal? Enter card answer:').closest<HTMLElement>('.card')!;
    await user.click(within(revealSection3).getByRole('button', { name: 'True' }));
    await user.click(within(revealSection3).getByRole('button', { name: 'Reveal Answers & Score' }));
    await user.click(screen.getByRole('button', { name: 'Final Standings' }));
    await user.click(screen.getByRole('button', { name: 'End Table' }));
    await user.click(screen.getByRole('button', { name: 'Confirm End' }));
    expect(screen.getByRole('button', { name: 'Create Table (Host)' })).toBeInTheDocument();
  });

  it('renders DiagnosticsModal diagnosis badges, clears logs, and resets defaults with confirmation', async () => {
    const user = userEvent.setup();
    const onDefaultsReset = vi.fn();
    clearDiagnostics();
    logDiag('info', 'session', 'sample_event');

    // Network diagnosis
    recordDiagnosis(
      classifyConnectionFailure({
        webrtcSupported: true,
        stage: 'ice_timeout',
        candidateStats: {
          totalRaw: 1,
          keptUdpHost: 1,
          ipv4Lan: 1,
          mdnsLocal: 0,
          ipv4Other: 0,
          ipv6Global: 0,
          ipv6LinkLocal: 0,
          loopbackFiltered: 0,
          tcpFiltered: 0,
          srflxOrRelay: 0,
        },
      }),
    );
    const { rerender } = render(
      <DiagnosticsModal open onDefaultsReset={onDefaultsReset} onClose={() => {}} />,
    );
    expect(screen.getByText('Wi-Fi / Network')).toBeInTheDocument();

    // Bug diagnosis
    act(() => {
      recordDiagnosis(classifyConnectionFailure({ webrtcSupported: true, stage: 'sdp_or_api' }));
    });
    rerender(<DiagnosticsModal open onDefaultsReset={onDefaultsReset} onClose={() => {}} />);
    expect(screen.getByText('Possible App Bug')).toBeInTheDocument();

    // Unsupported diagnosis
    act(() => {
      recordDiagnosis(classifyConnectionFailure({ webrtcSupported: false, stage: 'support' }));
    });
    rerender(<DiagnosticsModal open onDefaultsReset={onDefaultsReset} onClose={() => {}} />);
    expect(screen.getByText('Browser Unsupported')).toBeInTheDocument();

    // 2-step Reset Saved Defaults (Cancel then Confirm Reset)
    await user.click(screen.getByRole('button', { name: 'Reset Saved Defaults' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onDefaultsReset).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Reset Saved Defaults' }));
    await user.click(screen.getByRole('button', { name: 'Confirm Reset' }));
    expect(onDefaultsReset).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Defaults Cleared ✓' })).toBeInTheDocument();

    // Clear Logs
    await user.click(screen.getByRole('button', { name: 'Clear Logs' }));
    expect(screen.getByText(/No connection failures recorded yet/)).toBeInTheDocument();
  });

  it('triggers onOpenDiagnostics from AlertBanner Why? button and shows PlayerView finished standings', async () => {
    const user = userEvent.setup();
    const onDiag = vi.fn();
    const onDismiss = vi.fn();
    const first = render(
      <AlertBanner
        banner={{ kind: 'warn', text: 'Wi-Fi failed', showDiagnostics: true }}
        onDismiss={onDismiss}
        onOpenDiagnostics={onDiag}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Open connection diagnostics' }));
    expect(onDiag).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Dismiss message' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    first.unmount();

    // PlayerView finished standings + Leave Table
    let host = createInitialRoom('Alice');
    const sess = createDefaultPlayerSession();
    sess.roomId = host.roomId;
    sess.joined = true;
    sess.seats = [{ id: 'p_bob', name: 'Bob', color: '#f97316' }];
    host = applyClientRpc(host, {
      v: 1,
      roomId: host.roomId,
      deviceId: sess.deviceId,
      seq: 1,
      authToken: sess.authToken,
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Bob Phone',
      players: [{ id: 'p_bob', name: 'Bob', color: '#f97316' }],
    }).state;
    host = { ...startGame(host), phase: 'finished' };
    sess.snapshot = buildHostSnapshot(host);
    sess.manualOverrideActive = false;
    savePlayerSession(sess);

    render(<App />);
    await user.click(screen.getByRole('button', { name: 'Resume' }));
    expect(screen.getByText(/Final Standings/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Leave Table' }));
    expect(screen.getByRole('button', { name: 'Create Table (Host)' })).toBeInTheDocument();
  });

  it('auto-enables Wake Lock when WebRTC connects on Host and warns before disabling', async () => {
    const user = userEvent.setup();
    const requestMock = vi.fn(async () => ({
      released: false,
      release: async () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request: requestMock },
    });

    let room = createInitialRoom('Alice');
    room = applyClientRpc(room, {
      v: 1,
      roomId: room.roomId,
      deviceId: 'd_bob',
      seq: 1,
      authToken: 'secret_bob_1234',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob Phone',
      players: [{ id: 'p_bob', name: 'Bob', color: '#f59e0b' }],
    }).state;
    const ctrl = new HostController(room);
    const liveView = {
      ...ctrl.getViewSnapshot(),
      state: {
        ...ctrl.getViewSnapshot().state,
        devices: {
          ...ctrl.getViewSnapshot().state.devices,
          d_bob: {
            ...ctrl.getViewSnapshot().state.devices['d_bob']!,
            connected: true,
          },
        },
      },
    };
    const spy = vi.spyOn(sessionHooks, 'useHostController').mockReturnValue({
      controller: ctrl,
      view: liveView,
    });

    try {
      render(<HostView initialState={room} onExit={() => {}} />);
      const onBtn = await screen.findByRole('button', { name: 'Keep Awake: On' });
      expect(onBtn).toHaveAttribute('aria-pressed', 'true');

      // Clicking Keep Awake: On while WebRTC peer is connected must warn before disabling
      await user.click(onBtn);
      expect(
        screen.getByText(/Turning off Keep Awake lets this device lock/),
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Keep Awake: On' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );

      // Keep Awake On cancels warning
      await user.click(screen.getByRole('button', { name: 'Keep Awake On' }));
      expect(
        screen.queryByText(/Turning off Keep Awake lets this device lock/),
      ).not.toBeInTheDocument();

      // Disable Anyway actually disables Wake Lock
      await user.click(screen.getByRole('button', { name: 'Keep Awake: On' }));
      await user.click(screen.getByRole('button', { name: 'Disable Anyway' }));
      expect(await screen.findByRole('button', { name: 'Keep Awake: Off' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
    } finally {
      spy.mockRestore();
      ctrl.dispose();
      Reflect.deleteProperty(navigator, 'wakeLock');
    }
  });

  it('auto-enables Wake Lock on PlayerView when WebRTC opens and warns before disabling', async () => {
    const user = userEvent.setup();
    const requestMock = vi.fn(async () => ({
      released: false,
      release: async () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request: requestMock },
    });

    const sess = createDefaultPlayerSession();
    sess.roomId = 'ROOM1A';
    sess.joined = true;
    sess.transport = 'webrtc';
    const ctrl = new PlayerController(sess);
    const liveView = {
      ...ctrl.getViewSnapshot(),
      rtcStatus: 'open' as const,
      isRtcOpen: true,
      needsReconnect: false,
    };
    const spy = vi.spyOn(sessionHooks, 'usePlayerController').mockReturnValue({
      controller: ctrl,
      view: liveView,
    });

    try {
      render(<PlayerView initialSession={sess} onExit={() => {}} />);
      const onBtn = await screen.findByRole('button', { name: 'Keep Awake: On' });
      expect(onBtn).toHaveAttribute('aria-pressed', 'true');

      await user.click(onBtn);
      expect(
        screen.getByText(/Turning off Keep Awake lets your phone lock/),
      ).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Keep Awake On' }));
      expect(
        screen.queryByText(/Turning off Keep Awake lets your phone lock/),
      ).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Keep Awake: On' }));
      await user.click(screen.getByRole('button', { name: 'Disable Anyway' }));
      expect(await screen.findByRole('button', { name: 'Keep Awake: Off' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
    } finally {
      spy.mockRestore();
      ctrl.dispose();
      Reflect.deleteProperty(navigator, 'wakeLock');
    }
  });
});

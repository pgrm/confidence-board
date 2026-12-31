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
  selectRoundMode,
  setDeviceConnected,
  startGame,
  submitHostLocalBets,
} from '../src/engine/reducer';
import * as appUpdate from '../src/protocol/appUpdate';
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

  it('shows Connect Wi-Fi only in Offline QR mode and force-refreshes app while preserving hash and localStorage', async () => {
    const user = userEvent.setup();
    const { forceRefreshLatestVersion } = await import('../src/protocol/appUpdate');

    // 1. PlayerConnectionBar shows Connect Wi-Fi when !isRtcOpen and hides it when isRtcOpen
    const offlineSess = createDefaultPlayerSession();
    offlineSess.roomId = 'WIFI01';
    offlineSess.joined = true;
    offlineSess.transport = 'qr';
    const offlineCtrl = new PlayerController(offlineSess);
    const offSpy = vi.spyOn(sessionHooks, 'usePlayerController').mockReturnValue({
      controller: offlineCtrl,
      view: { ...offlineCtrl.getViewSnapshot(), rtcStatus: 'idle', isRtcOpen: false, needsReconnect: false },
    });
    try {
      const r1 = render(<PlayerView initialSession={offlineSess} onExit={() => {}} />);
      expect(screen.getByRole('button', { name: /Connect Wi-Fi/ })).toBeInTheDocument();
      r1.unmount();

      offSpy.mockReturnValue({
        controller: offlineCtrl,
        view: { ...offlineCtrl.getViewSnapshot(), rtcStatus: 'open', isRtcOpen: true, needsReconnect: false },
      });
      const r2 = render(<PlayerView initialSession={offlineSess} onExit={() => {}} />);
      expect(screen.queryByRole('button', { name: /Connect Wi-Fi/ })).not.toBeInTheDocument();
      r2.unmount();
    } finally {
      offSpy.mockRestore();
      offlineCtrl.dispose();
    }

    // 2. Top-bar Force Refresh button shows confirmation with running version and Cancel
    const r3 = render(<App />);
    const refreshBtn = screen.getByRole('button', { name: 'Force refresh latest version' });
    await user.click(refreshBtn);
    const region = screen.getByRole('region', { name: 'Force Refresh Confirmation' });
    expect(region).toHaveTextContent(/clear app cache and force reload/i);
    expect(within(region).getByRole('button', { name: /Force Refresh Now/ })).toBeInTheDocument();
    await user.click(within(region).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('region', { name: 'Force Refresh Confirmation' })).not.toBeInTheDocument();
    r3.unmount();

    // 3. forceRefreshLatestVersion probes reachability, unregisters only this app's SW, deletes only its caches, keeps localStorage & hash
    localStorage.setItem('cb_keep_me', 'yes');
    const appScope = 'https://pgrm.github.io/confidence-board/';
    const appCache = `workbox-precache-v2-${appScope}`;
    const otherCache = 'workbox-precache-v2-https://pgrm.github.io/other-app/';
    const unregister = vi.fn(async () => true);
    const getRegistration = vi.fn(async () => ({ scope: appScope, unregister }));
    const cacheDelete = vi.fn(async () => true);
    const cacheKeys = vi.fn(async () => [appCache, otherCache]);
    const replaceSpy = vi.fn();
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));

    const origSwDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    const origOnLineDesc = Object.getOwnPropertyDescriptor(navigator, 'onLine');
    const origCaches = (globalThis as { caches?: unknown }).caches;
    const origFetch = (globalThis as { fetch?: unknown }).fetch;
    const origLocation = window.location;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { getRegistration },
    });
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: { keys: cacheKeys, delete: cacheDelete },
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: fetchSpy,
    });
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        href: 'https://pgrm.github.io/confidence-board/#r=ABC123&w=W1:TEST',
        replace: replaceSpy,
      },
    });
    try {
      // Offline keeps SW & caches intact
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
      await expect(forceRefreshLatestVersion()).rejects.toThrow(/Offline/i);
      expect(unregister).not.toHaveBeenCalled();
      expect(cacheDelete).not.toHaveBeenCalled();
      expect(replaceSpy).not.toHaveBeenCalled();

      // Failed fetch (HTTP 503) keeps SW & caches intact
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 503 });
      await expect(forceRefreshLatestVersion()).rejects.toThrow(/503/);
      expect(unregister).not.toHaveBeenCalled();
      expect(cacheDelete).not.toHaveBeenCalled();
      expect(replaceSpy).not.toHaveBeenCalled();

      // Online + fetch OK unregisters only this app's SW and deletes only its cache
      await forceRefreshLatestVersion();
      expect(getRegistration).toHaveBeenCalledTimes(1);
      expect(unregister).toHaveBeenCalledTimes(1);
      expect(cacheKeys).toHaveBeenCalledTimes(1);
      expect(cacheDelete).toHaveBeenCalledTimes(1);
      expect(cacheDelete).toHaveBeenCalledWith(appCache);
      expect(cacheDelete).not.toHaveBeenCalledWith(otherCache);
      expect(localStorage.getItem('cb_keep_me')).toBe('yes');
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      const nextUrl = String(replaceSpy.mock.calls[0]![0]);
      expect(nextUrl).toMatch(/[?&]_v=\d+/);
      expect(nextUrl).toContain('#r=ABC123&w=W1:TEST');
    } finally {
      if (origSwDesc) Object.defineProperty(navigator, 'serviceWorker', origSwDesc);
      else Reflect.deleteProperty(navigator, 'serviceWorker');
      if (origOnLineDesc) Object.defineProperty(navigator, 'onLine', origOnLineDesc);
      else Reflect.deleteProperty(navigator, 'onLine');
      if (origCaches !== undefined) {
        Object.defineProperty(globalThis, 'caches', { configurable: true, value: origCaches });
      } else {
        Reflect.deleteProperty(globalThis, 'caches');
      }
      if (origFetch !== undefined) {
        Object.defineProperty(globalThis, 'fetch', { configurable: true, value: origFetch });
      } else {
        Reflect.deleteProperty(globalThis, 'fetch');
      }
      Object.defineProperty(window, 'location', { configurable: true, value: origLocation });
      localStorage.removeItem('cb_keep_me');
    }
  });

  it('routes Offer QRs scanned inside Scan Host Sync QR modal and watches SW updates safely', async () => {
    const user = userEvent.setup();
    const { watchServiceWorkerUpdates } = await import('../src/protocol/appUpdate');

    // 1. Scanning an Offer QR inside Scan Host Sync QR modal delegates to acceptOfferQr
    const sess = createDefaultPlayerSession();
    sess.roomId = 'SYNC99';
    sess.joined = true;
    sess.transport = 'qr';
    const ctrl = new PlayerController(sess);
    const acceptOfferSpy = vi.spyOn(ctrl, 'acceptOfferQr').mockResolvedValue(null);
    const hookSpy = vi.spyOn(sessionHooks, 'usePlayerController').mockReturnValue({
      controller: ctrl,
      view: { ...ctrl.getViewSnapshot(), rtcStatus: 'idle', isRtcOpen: false, needsReconnect: false },
    });
    const offerToken = compressSdp({ type: 'offer', sdp: SAMPLE_OFFER_SDP });
    try {
      render(<PlayerView initialSession={sess} onExit={() => {}} />);
      await user.click(screen.getByRole('button', { name: 'Scan Sync QR' }));
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByText('Scan Host Sync QR')).toBeInTheDocument();
      const input = await within(dialog).findByPlaceholderText(
        /Paste C1:\.\.\., E1:\.\.\., W1:\.\.\./,
      );
      await user.click(input);
      await user.paste(offerToken);
      await user.click(within(dialog).getByRole('button', { name: 'Submit Code' }));
      expect(acceptOfferSpy).toHaveBeenCalledWith(offerToken);
    } finally {
      hookSpy.mockRestore();
      acceptOfferSpy.mockRestore();
      ctrl.dispose();
    }

    // 2. watchServiceWorkerUpdates ignores first install (controller === null)
    const origSwDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker');
    try {
      const makeSw = (controller: object | null) => {
        const listeners = new Map<string, Set<EventListener>>();
        const regListeners = new Map<string, Set<EventListener>>();
        const installingListeners = new Map<string, Set<EventListener>>();
        const installing = {
          state: 'installing',
          addEventListener: vi.fn((t: string, fn: EventListener) => {
            if (!installingListeners.has(t)) installingListeners.set(t, new Set());
            installingListeners.get(t)!.add(fn);
          }),
          removeEventListener: vi.fn((t: string, fn: EventListener) => {
            installingListeners.get(t)?.delete(fn);
          }),
        };
        const reg = {
          scope: new URL('./', window.location.href).href,
          waiting: null,
          installing,
          update: vi.fn(async () => {}),
          addEventListener: vi.fn((t: string, fn: EventListener) => {
            if (!regListeners.has(t)) regListeners.set(t, new Set());
            regListeners.get(t)!.add(fn);
          }),
          removeEventListener: vi.fn((t: string, fn: EventListener) => {
            regListeners.get(t)?.delete(fn);
          }),
        };
        const sw = {
          controller,
          getRegistration: vi.fn(async () => reg),
          getRegistrations: vi.fn(async () => [reg]),
          addEventListener: vi.fn((t: string, fn: EventListener) => {
            if (!listeners.has(t)) listeners.set(t, new Set());
            listeners.get(t)!.add(fn);
          }),
          removeEventListener: vi.fn((t: string, fn: EventListener) => {
            listeners.get(t)?.delete(fn);
          }),
        };
        return { sw, reg, installing, listeners, regListeners, installingListeners };
      };

      const firstInstall = makeSw(null);
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: firstInstall.sw });
      const onFirst = vi.fn();
      const stopFirst = watchServiceWorkerUpdates(onFirst);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      // Initial claim is suppressed, but flips hasController = true so later updates notify
      for (const fn of firstInstall.listeners.get('controllerchange') ?? []) fn(new Event('controllerchange'));
      expect(onFirst).not.toHaveBeenCalled();
      for (const fn of firstInstall.regListeners.get('updatefound') ?? []) fn(new Event('updatefound'));
      firstInstall.installing.state = 'installed';
      for (const fn of firstInstall.installingListeners.get('statechange') ?? []) fn(new Event('statechange'));
      expect(onFirst).toHaveBeenCalledTimes(1);
      stopFirst();

      const returning = makeSw({});
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: returning.sw });
      const onReturn = vi.fn();
      const stopReturn = watchServiceWorkerUpdates(onReturn);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      for (const fn of returning.regListeners.get('updatefound') ?? []) fn(new Event('updatefound'));
      returning.installing.state = 'installed';
      for (const fn of returning.installingListeners.get('statechange') ?? []) fn(new Event('statechange'));
      expect(onReturn).toHaveBeenCalledTimes(1);
      expect(returning.installing.removeEventListener).toHaveBeenCalled();
      stopReturn();
      expect(returning.sw.removeEventListener).toHaveBeenCalledWith('controllerchange', expect.any(Function));
      expect(returning.reg.removeEventListener).toHaveBeenCalledWith('updatefound', expect.any(Function));
    } finally {
      if (origSwDesc) Object.defineProperty(navigator, 'serviceWorker', origSwDesc);
      else Reflect.deleteProperty(navigator, 'serviceWorker');
    }
  });

  it('shows masked locked choices, edits owned profile, and switches to Offline QR from reconnect banner in PlayerView', async () => {
    const user = userEvent.setup();
    let host = createInitialRoom('Alice');
    const sess = createDefaultPlayerSession();
    sess.roomId = host.roomId;
    sess.joined = true;
    sess.transport = 'webrtc';
    sess.seats = [{ id: 'p_bob', name: 'Bob', color: '#f59e0b' }];
    host = applyClientRpc(host, {
      v: 1,
      roomId: host.roomId,
      deviceId: sess.deviceId,
      seq: 1,
      authToken: sess.authToken,
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob Phone',
      players: [{ id: 'p_bob', name: 'Bob', color: '#f59e0b' }],
    }).state;
    host = startGame(host);
    host = selectRoundMode(host, 'true_false');
    host = submitHostLocalBets(host, [
      { playerId: host.players[0]!.id, choice: 'TRUE', token: 10 },
    ]);
    sess.snapshot = buildHostSnapshot(host);
    expect(sess.snapshot.lockedChoices).toEqual({ [host.players[0]!.id]: 'TRUE' });

    const ctrl = new PlayerController(sess);
    const updateSpy = vi.spyOn(ctrl, 'updateOwnedProfiles').mockReturnValue({ error: null });
    const switchSpy = vi.spyOn(ctrl, 'switchTransport').mockImplementation(() => {});
    const hookSpy = vi.spyOn(sessionHooks, 'usePlayerController').mockReturnValue({
      controller: ctrl,
      view: {
        ...ctrl.getViewSnapshot(),
        rtcStatus: 'disconnected',
        isRtcOpen: false,
        needsReconnect: true,
      },
    });

    try {
      render(<PlayerView initialSession={sess} onExit={() => {}} />);

      const lockedStrip = screen.getByText('Table picks (token values hidden)').closest<HTMLElement>('.card-subtle')!;
      expect(lockedStrip).toHaveTextContent('Alice: True · 🔒');
      expect(lockedStrip).not.toHaveTextContent('10');

      // Reconnect banner shows Reconnect Wi-Fi and suppresses duplicate Connect Wi-Fi button
      expect(screen.getByRole('button', { name: 'Reconnect Wi-Fi' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Connect Wi-Fi/ })).not.toBeInTheDocument();

      // Inline profile edit invokes updateOwnedProfiles
      await user.click(screen.getByRole('button', { name: 'Edit name and color' }));
      const nameInput = screen.getByLabelText('Player name');
      await user.clear(nameInput);
      await user.type(nameInput, 'Bobby');
      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(updateSpy).toHaveBeenCalledWith([{ id: 'p_bob', name: 'Bobby', color: '#f59e0b' }]);
      expect(screen.queryByLabelText('Player name')).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Use Offline QR' }));
      expect(switchSpy).toHaveBeenCalledWith('qr');
    } finally {
      hookSpy.mockRestore();
      updateSpy.mockRestore();
      switchSpy.mockRestore();
      ctrl.dispose();
    }
  });

  it('shows HostDisconnectBanner, edits lobby player inline, opens Seats drawer, and switches disconnected device to QR', async () => {
    const user = userEvent.setup();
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
    room = setDeviceConnected(room, 'd_bob', false);

    render(<HostView initialState={room} onExit={() => {}} />);

    expect(screen.getByText('1 Phone Disconnected')).toBeInTheDocument();

    // Inline lobby profile edit
    await user.click(screen.getByRole('button', { name: 'Edit Bob name and color' }));
    const input = screen.getByLabelText('Player name');
    await user.clear(input);
    await user.type(input, 'Robert');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getAllByText('Robert').length).toBeGreaterThan(0);

    // Open & close Seats drawer
    await user.click(screen.getByRole('button', { name: /Seats & Sync/ }));
    expect(screen.getByText('Seats, Failover & Sync')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText('Seats, Failover & Sync')).not.toBeInTheDocument();

    // Switch disconnected device to Offline QR -> banner disappears
    await user.click(screen.getByRole('button', { name: 'Switch to Offline QR' }));
    expect(screen.queryByText('1 Phone Disconnected')).not.toBeInTheDocument();
  });

  it('confirms Force Refresh App and Reset Saved Defaults in DiagnosticsModal, and renders SW update banner in App', async () => {
    const user = userEvent.setup();
    const onDefaultsReset = vi.fn();

    const diag = render(
      <DiagnosticsModal open onDefaultsReset={onDefaultsReset} onClose={() => {}} />,
    );
    await user.click(screen.getByRole('button', { name: '↻ Force Refresh App' }));
    expect(screen.getByRole('button', { name: 'Confirm Refresh' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: '↻ Force Refresh App' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Reset Saved Defaults' }));
    await user.click(screen.getByRole('button', { name: 'Confirm Reset' }));
    expect(onDefaultsReset).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Defaults Cleared ✓' })).toBeInTheDocument();
    diag.unmount();

    const swSpy = vi
      .spyOn(appUpdate, 'watchServiceWorkerUpdates')
      .mockImplementation((onUpdateReady) => {
        onUpdateReady();
        return () => {};
      });
    try {
      render(<App />);
      expect(
        screen.getByText('A newer version of Confidence Board is ready.'),
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '↻ Refresh Now' })).toBeInTheDocument();
    } finally {
      swSpy.mockRestore();
    }
  });

  it('restores saved wakeLockEnabled preference on normal Host and Offline QR Player, and hides stale picks after local round advance', async () => {
    const user = userEvent.setup();
    const { saveUserPreferences } = await import('../src/protocol/preferences');
    saveUserPreferences({ wakeLockEnabled: true });

    const origWakeLockDesc = Object.getOwnPropertyDescriptor(navigator, 'wakeLock');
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

    try {
      // 1. Normal Host (not displayOnly) restores saved Keep Awake preference
      const hostView = render(<HostView initialState={createInitialRoom('Alice')} onExit={() => {}} />);
      expect(await screen.findByRole('button', { name: 'Keep Awake: On' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      hostView.unmount();

      // 2. Offline QR Player restores saved Keep Awake AND hides stale round-1 picks after advancing locally to R2
      let host = createInitialRoom('Alice');
      const sess = createDefaultPlayerSession();
      sess.roomId = host.roomId;
      sess.joined = true;
      sess.transport = 'qr';
      sess.seats = [{ id: 'p_bob', name: 'Bob', color: '#f59e0b' }];
      host = applyClientRpc(host, {
        v: 1,
        roomId: host.roomId,
        deviceId: sess.deviceId,
        seq: 1,
        authToken: sess.authToken,
        type: 'JOIN_DEVICE',
        transport: 'qr',
        label: 'Bob Phone',
        players: [{ id: 'p_bob', name: 'Bob', color: '#f59e0b' }],
      }).state;
      host = startGame(host);
      host = selectRoundMode(host, 'true_false');
      host = submitHostLocalBets(host, [
        { playerId: host.players[0]!.id, choice: 'TRUE', token: 10 },
      ]);
      sess.snapshot = buildHostSnapshot(host);

      const playerView = render(<PlayerView initialSession={sess} onExit={() => {}} />);
      expect(await screen.findByRole('button', { name: 'Keep Awake: On' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(screen.getByText('Table picks (token values hidden)')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /Advance Local Round Counter/ }));
      expect(screen.queryByText('Table picks (token values hidden)')).not.toBeInTheDocument();
      playerView.unmount();
    } finally {
      if (origWakeLockDesc) Object.defineProperty(navigator, 'wakeLock', origWakeLockDesc);
      else Reflect.deleteProperty(navigator, 'wakeLock');
      localStorage.clear();
    }
  });

  it('edits shared-phone seats one at a time and shows separate Profile Update QR button', async () => {
    const user = userEvent.setup();
    let host = createInitialRoom('Host');
    const sess = createDefaultPlayerSession();
    sess.roomId = host.roomId;
    sess.joined = true;
    sess.transport = 'qr';
    sess.seats = [
      { id: 'p_alice', name: 'Alice', color: '#f59e0b' },
      { id: 'p_bob', name: 'Bob', color: '#10b981' },
    ];
    host = applyClientRpc(host, {
      v: 1,
      roomId: host.roomId,
      deviceId: sess.deviceId,
      seq: 1,
      authToken: sess.authToken,
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Alice + Bob Phone',
      players: sess.seats,
    }).state;
    sess.snapshot = buildHostSnapshot(host);

    const ctrl = new PlayerController(sess);
    const updateSpy = vi.spyOn(ctrl, 'updateOwnedProfiles').mockReturnValue({ error: null });
    const hookSpy = vi.spyOn(sessionHooks, 'usePlayerController').mockReturnValue({
      controller: ctrl,
      view: {
        ...ctrl.getViewSnapshot(),
        lastBatchQr: { title: 'Bet QR', subtitle: 'Pick', value: 'E1:BET', kind: 'rpc' },
        lastProfileQr: { title: 'Profile QR', subtitle: 'Prof', value: 'E1:PROF', kind: 'rpc' },
      },
    });

    try {
      render(<PlayerView initialSession={sess} onExit={() => {}} />);

      expect(screen.getByRole('button', { name: 'Show Last Locked-In QR Again' })).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Show Last Profile Update QR Again' }));
      const profDialog = screen.getByRole('dialog');
      expect(within(profDialog).getByText('Profile QR')).toBeInTheDocument();
      expect(profDialog.querySelector('textarea[readonly]')).toHaveValue('E1:PROF');
      await user.click(within(profDialog).getAllByRole('button', { name: 'Close' })[0]!);

      // Open profile panel -> shows seat picker (never mounts two sibling editors at once)
      await user.click(screen.getByRole('button', { name: 'Edit name and color' }));
      expect(screen.getByRole('button', { name: 'Edit Alice' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Edit Bob' })).toBeInTheDocument();
      expect(screen.queryAllByLabelText('Player name')).toHaveLength(0);

      // Edit Alice and save -> returns cleanly to picker with Bob ready
      await user.click(screen.getByRole('button', { name: 'Edit Alice' }));
      expect(screen.getAllByLabelText('Player name')).toHaveLength(1);
      const aliceInput = screen.getByLabelText('Player name');
      await user.clear(aliceInput);
      await user.type(aliceInput, 'Alicia');
      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(updateSpy).toHaveBeenCalledWith([
        { id: 'p_alice', name: 'Alicia', color: '#f59e0b' },
        { id: 'p_bob', name: 'Bob', color: '#10b981' },
      ]);
      expect(screen.getByRole('button', { name: 'Edit Bob' })).toBeInTheDocument();

      // Edit Bob cleanly
      await user.click(screen.getByRole('button', { name: 'Edit Bob' }));
      expect(screen.getByLabelText('Player name')).toHaveValue('Bob');
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.getByRole('button', { name: 'Edit Alice' })).toBeInTheDocument();
    } finally {
      hookSpy.mockRestore();
      updateSpy.mockRestore();
      ctrl.dispose();
    }
  });
});

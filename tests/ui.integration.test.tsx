import { StrictMode } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { App } from '../src/App';
import {
  addHostLocalPlayer,
  applyClientRpc,
  buildHostSnapshot,
  createInitialRoom,
  startGame,
} from '../src/engine/reducer';
import { saveHostState, savePlayerSession } from '../src/protocol/storage';
import { createDefaultPlayerSession } from '../src/session/playerController';
import { QrScanModal } from '../src/ui/QrModal';

describe('UI integration flows', () => {
  it('runs Host full True/False round with Friendship Override and commits score', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.type(screen.getByPlaceholderText('e.g. Alex'), 'Alice');
    await user.click(screen.getByRole('button', { name: 'Create Table (Host)' }));

    // Lobby: add local seat Bob and start
    await user.type(screen.getByPlaceholderText('Add local player on Host phone...'), 'Bob');
    await user.click(screen.getByRole('button', { name: '+ Add' }));
    await user.click(screen.getByRole('button', { name: /Start Game \(2 Players\)/ }));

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

    // Join via QR-RPC -> shows Join QR
    await user.click(screen.getByRole('button', { name: /Join via QR-RPC/ }));
    const joinDialog = screen.getByRole('dialog');
    expect(within(joinDialog).getByText('Join Table QR')).toBeInTheDocument();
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
    expect(screen.getByRole('button', { name: 'Use QR-RPC' })).toBeInTheDocument();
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
    expect(screen.getByText('Players (2)')).toBeInTheDocument();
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
    await user.type(within(dialog).getByPlaceholderText(/Paste E1/), 'BAD');
    await user.click(within(dialog).getByRole('button', { name: 'Submit Code' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Rejected code');
  });
});

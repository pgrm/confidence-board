import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  applyClientRpc,
  createInitialRoom,
  setDeviceConnected,
} from '../src/engine/reducer';
import { ALL_PLAYER_COLORS, OVERFLOW_PLAYER_COLORS } from '../src/engine/helpers';
import { PLAYER_COLORS } from '../src/engine/types';
import { ColorSwatchPicker } from '../src/ui/shared/ColorSwatchPicker';
import { PlayerConnectionBar } from '../src/ui/player/PlayerConnectionBar';
import { StandingsCard } from '../src/ui/shared/StandingsCard';
import { PlayerProfileEditor } from '../src/ui/shared/PlayerProfileEditor';
import { useWakeLock } from '../src/ui/shared/useWakeLock';
import { HostDisconnectBanner } from '../src/ui/host/HostDisconnectBanner';
import { HostSeatsDrawer } from '../src/ui/host/HostSeatsDrawer';
import { PlayerLobby, formatModeOptions } from '../src/ui/player/PlayerLobby';
import { LocalHandoff } from '../src/ui/LocalHandoff';
import { PlayerBetTray, PlayerEstimateTray } from '../src/ui/PlayerTray';
import { Scratchpad } from '../src/ui/Scratchpad';

describe('shared UI components', () => {
  it('StandingsCard uses standard competition ranking (1, 1, 3) and highlights tied #1 winners', () => {
    const onAction = vi.fn();
    render(
      <StandingsCard
        standings={[
          { id: 'p2', name: 'Bob', color: '#f59e0b', score: 10 },
          { id: 'p1', name: 'Alice', color: '#38bdf8', score: 10 },
          { id: 'p3', name: 'Carol', color: '#10b981', score: 4 },
        ]}
        actionLabel="Done"
        onAction={onAction}
      />,
    );

    expect(screen.getAllByText('#1')).toHaveLength(2);
    expect(screen.getByText('#3')).toBeInTheDocument();
    expect(screen.queryByText('#2')).not.toBeInTheDocument();
  });

  it('LocalHandoff supports Back, Hide Tray, and onAllDone', async () => {
    const user = userEvent.setup();
    const onAllDone = vi.fn();
    render(
      <LocalHandoff
        seats={[
          { id: 'a', name: 'Alice', color: '#38bdf8', done: true },
          { id: 'b', name: 'Bob', color: '#f59e0b', done: true },
        ]}
        actionLabel="Seats"
        renderSeat={(seat) => <div>Tray for {seat.name}</div>}
        onAllDone={onAllDone}
        allDoneLabel="Submit Batch"
      />,
    );

    await user.click(screen.getByRole('button', { name: /Alice/ }));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(screen.getByRole('button', { name: /Bob/ }));
    await user.click(screen.getByRole('button', { name: /I am Bob/ }));
    expect(screen.getByText('Tray for Bob')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Hide Tray' }));
    await user.click(screen.getByRole('button', { name: 'Submit Batch' }));
    expect(onAllDone).toHaveBeenCalledTimes(1);
  });

  it('Scratchpad renders cleanly and disables Clear until drawn on', () => {
    render(<Scratchpad />);
    expect(screen.getByRole('button', { name: 'Clear' })).toBeDisabled();
  });

  it('useWakeLock retries rapid toggle-off/on, re-acquires on visibilitychange, and releases on unmount', async () => {
    const user = userEvent.setup();
    const sentinels: Array<{
      released: boolean;
      release: ReturnType<typeof vi.fn>;
      listeners: Set<() => void>;
    }> = [];
    let resolveFirst: (() => void) | null = null;
    let callCount = 0;

    const makeSentinel = () => {
      const listeners = new Set<() => void>();
      const s = {
        released: false,
        release: vi.fn(async () => {
          s.released = true;
          for (const fn of listeners) fn();
        }),
        addEventListener: (_t: 'release', fn: () => void) => listeners.add(fn),
        removeEventListener: (_t: 'release', fn: () => void) => listeners.delete(fn),
        listeners,
      };
      sentinels.push(s);
      return s;
    };

    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: {
        request: vi.fn(async () => {
          callCount += 1;
          const s = makeSentinel();
          if (callCount === 1) {
            await new Promise<void>((res) => {
              resolveFirst = res;
            });
          }
          return s;
        }),
      },
    });

    function Harness() {
      const wl = useWakeLock(true);
      return (
        <button type="button" onClick={wl.toggle}>
          {wl.active ? 'active' : wl.enabled ? 'enabled' : 'off'}
        </button>
      );
    }

    try {
      const view = render(<Harness />);
      const btn = screen.getByRole('button');

      // Rapid true -> false -> true while first request is still pending
      await user.click(btn);
      await user.click(btn);
      await user.click(btn);
      await act(async () => {
        resolveFirst?.();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(sentinels[0]!.release).toHaveBeenCalledTimes(1);
      expect(sentinels[1]).toBeDefined();
      expect(btn).toHaveTextContent('active');

      // External release -> visibilitychange re-acquires
      await act(async () => {
        sentinels[1]!.released = true;
        for (const fn of sentinels[1]!.listeners) fn();
      });
      expect(btn).toHaveTextContent('enabled');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
      });
      expect(btn).toHaveTextContent('active');

      // Unmount releases active sentinel
      view.unmount();
      expect(sentinels[2]!.release).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(navigator, 'wakeLock');
    }
  });

  it('PlayerBetTray hides token value after locking in and toggles visibility cleanly', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(
      <PlayerBetTray
        playerName="Alice"
        mode="true_false"
        tokenValues={[1, 5, 10]}
        usedTokens={[]}
        numberLine={null}
        onSubmit={onSubmit}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'True' }));
    await user.click(screen.getByRole('button', { name: 'Token 10' }));
    await user.click(screen.getByRole('button', { name: 'Lock In Bet (10)' }));

    expect(onSubmit).toHaveBeenCalledWith('TRUE', 10);
    expect(screen.getByText(/Bet Locked In/)).toBeInTheDocument();
    expect(screen.getByText('True')).toBeInTheDocument();
    expect(screen.getByText(/🔒 Hidden/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Token 10' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Show \/ Change Bet/ }));
    expect(screen.getByRole('button', { name: 'Token 10' })).toBeInTheDocument();
  });

  it('PlayerEstimateTray hides estimate after locking in and allows re-opening', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<PlayerEstimateTray playerName="Alice" onSubmit={onSubmit} />);

    await user.type(screen.getByPlaceholderText(/384,400/), '4200');
    await user.click(screen.getByRole('button', { name: 'Lock In Estimate' }));

    expect(onSubmit).toHaveBeenCalledWith(4200, '4,200');
    expect(screen.getByText(/Estimate Locked In/)).toBeInTheDocument();
    expect(screen.getByText(/🔒 Hidden/)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/384,400/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Show \/ Change Estimate/ }));
    expect(screen.getByPlaceholderText(/384,400/)).toHaveValue('4200');
  });

  it('PlayerProfileEditor validates empty name, surfaces save errors, disables taken colors, and saves valid edits', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockReturnValueOnce('Color already taken').mockReturnValueOnce(null);
    const onCancel = vi.fn();

    render(
      <PlayerProfileEditor
        title="Edit Alice"
        initialName="Alice"
        initialColor={PLAYER_COLORS[0]}
        disabledColors={[PLAYER_COLORS[1]]}
        disabledOwners={{ [PLAYER_COLORS[1]]: 'Bob' }}
        onSave={onSave}
        onCancel={onCancel}
      />,
    );

    expect(screen.getByText('Edit Alice')).toBeInTheDocument();
    const takenSwatch = screen.getByRole('button', {
      name: `Edit color ${PLAYER_COLORS[1]} (taken by Bob)`,
    });
    expect(takenSwatch).toBeDisabled();
    expect(takenSwatch).toHaveAttribute('title', 'Taken by Bob');

    const input = screen.getByLabelText('Player name');
    await user.clear(input);
    await user.type(input, '   ');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Player name cannot be empty.');
    expect(onSave).not.toHaveBeenCalled();

    // First save returns error -> keeps editor open; typing clears alert
    await user.clear(input);
    await user.type(input, 'Alicia');
    await user.click(screen.getByRole('button', { name: `Edit color ${PLAYER_COLORS[2]}` }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({ name: 'Alicia', color: PLAYER_COLORS[2] });
    expect(screen.getByRole('alert')).toHaveTextContent('Color already taken');
    expect(onCancel).not.toHaveBeenCalled();

    await user.type(input, '!');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Second save succeeds -> calls onCancel
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenLastCalledWith({ name: 'Alicia!', color: PLAYER_COLORS[2] });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('HostDisconnectBanner renders empty, single, and multiple disconnected device actions', async () => {
    const user = userEvent.setup();
    const onReconnect = vi.fn();
    const onSwitchToQr = vi.fn();
    const onScanQr = vi.fn();

    const { container, rerender } = render(
      <HostDisconnectBanner
        disconnectedDevices={[]}
        onReconnect={onReconnect}
        onSwitchToQr={onSwitchToQr}
        onScanQr={onScanQr}
      />,
    );
    expect(container.firstChild).toBeNull();

    const bob = { deviceId: 'd_bob', names: 'Bob', playerIds: ['p_bob'] };
    rerender(
      <HostDisconnectBanner
        disconnectedDevices={[bob]}
        onReconnect={onReconnect}
        onSwitchToQr={onSwitchToQr}
        onScanQr={onScanQr}
      />,
    );
    expect(screen.getByText('1 Phone Disconnected')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reconnect Bob' }));
    await user.click(screen.getByRole('button', { name: 'Switch to Offline QR' }));
    await user.click(screen.getByRole('button', { name: '📷 Scan Player QR' }));
    expect(onReconnect).toHaveBeenCalledWith(bob);
    expect(onSwitchToQr).toHaveBeenCalledWith('d_bob');
    expect(onScanQr).toHaveBeenCalledTimes(1);

    const carol = { deviceId: 'd_carol', names: 'Carol', playerIds: ['p_carol'] };
    rerender(
      <HostDisconnectBanner
        disconnectedDevices={[bob, carol]}
        onReconnect={onReconnect}
        onSwitchToQr={onSwitchToQr}
        onScanQr={onScanQr}
      />,
    );
    expect(screen.getByText('2 Phones Disconnected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reconnect Wi-Fi' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Switch to Offline QR' })).not.toBeInTheDocument();
  });

  it('HostSeatsDrawer supports inline profile edit, reconnect, transport toggle, takeover, and actions', async () => {
    const user = userEvent.setup();
    let state = createInitialRoom('Alice', PLAYER_COLORS[0]);
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_bob',
      seq: 1,
      authToken: 'secret_bob_1234',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Bob Phone',
      players: [{ id: 'p_bob', name: 'Bob', color: PLAYER_COLORS[1] }],
    }).state;
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_carol',
      seq: 1,
      authToken: 'secret_carol_1234',
      type: 'JOIN_DEVICE',
      transport: 'webrtc',
      label: 'Carol Phone',
      players: [{ id: 'p_carol', name: 'Carol', color: PLAYER_COLORS[2] }],
    }).state;
    state = setDeviceConnected(state, 'd_carol', false);
    state = applyClientRpc(state, {
      v: 1,
      roomId: state.roomId,
      deviceId: 'd_dave',
      seq: 1,
      authToken: 'secret_dave_1234',
      type: 'JOIN_DEVICE',
      transport: 'qr',
      label: 'Dave Phone',
      players: [{ id: 'p_dave', name: 'Dave', color: PLAYER_COLORS[3] }],
    }).state;

    const onClose = vi.fn();
    const onSetDeviceTransport = vi.fn();
    const onTakeOverPlayer = vi.fn();
    const onRemoveLocalPlayer = vi.fn();
    const onAddLocalPlayer = vi.fn(() => true);
    const onEditPlayer = vi.fn(() => null);
    const onPairWebRtc = vi.fn();
    const onShowSyncQr = vi.fn();
    const onResetGame = vi.fn();

    render(
      <HostSeatsDrawer
        state={state}
        onClose={onClose}
        onSetDeviceTransport={onSetDeviceTransport}
        onTakeOverPlayer={onTakeOverPlayer}
        onRemoveLocalPlayer={onRemoveLocalPlayer}
        onAddLocalPlayer={onAddLocalPlayer}
        onEditPlayer={onEditPlayer}
        onPairWebRtc={onPairWebRtc}
        onShowSyncQr={onShowSyncQr}
        onResetGame={onResetGame}
      />,
    );

    const bobRow = screen.getByText('Bob').closest<HTMLElement>('.player-row')!;
    const carolRow = screen.getByText('Carol').closest<HTMLElement>('.player-row')!;
    const daveRow = screen.getByText('Dave').closest<HTMLElement>('.player-row')!;

    expect(within(carolRow).getByText('Wi-Fi Offline')).toBeInTheDocument();
    await user.click(within(carolRow).getByRole('button', { name: 'Reconnect' }));
    expect(onPairWebRtc).toHaveBeenCalledWith('Carol');

    await user.click(within(bobRow).getByRole('button', { name: 'Use QR' }));
    expect(onSetDeviceTransport).toHaveBeenCalledWith('d_bob', 'qr');

    await user.click(within(daveRow).getByRole('button', { name: 'Use Wi-Fi' }));
    expect(onSetDeviceTransport).toHaveBeenCalledWith('d_dave', 'webrtc');

    await user.click(within(bobRow).getByRole('button', { name: 'Take Over' }));
    expect(onTakeOverPlayer).toHaveBeenCalledWith('p_bob');

    // Inline edit Bob
    await user.click(within(bobRow).getByRole('button', { name: /Name \/ Color/ }));
    const nameInput = screen.getByLabelText('Player name');
    await user.clear(nameInput);
    await user.type(nameInput, 'Bobby');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onEditPlayer).toHaveBeenCalledWith('p_bob', { name: 'Bobby', color: PLAYER_COLORS[1] });

    await user.click(screen.getByRole('button', { name: 'Re-pair Wi-Fi (QR)' }));
    await user.click(screen.getByRole('button', { name: 'Show Sync QR' }));
    await user.click(screen.getByRole('button', { name: 'End / Exit Table' }));
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(onPairWebRtc).toHaveBeenCalledWith();
    expect(onShowSyncQr).toHaveBeenCalledTimes(1);
    expect(onResetGame).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('PlayerLobby handles multi-seat phone sharing, pending offer actions, and formatModeOptions', async () => {
    const user = userEvent.setup();
    const callbacks = {
      onJoinTable: vi.fn(),
      onBack: vi.fn(),
      onChangeRoomId: vi.fn(),
      onScanJoinQr: vi.fn(),
      onAddSeat: vi.fn(),
      onUpdateSeat: vi.fn(),
      onRemoveSeat: vi.fn(),
      onJoinOfflineOnly: vi.fn(),
    };

    const { rerender } = render(
      <PlayerLobby
        roomId="K7M2P9"
        seats={[
          { id: 's1', name: 'Alice', color: PLAYER_COLORS[0] },
          { id: 's2', name: 'Bob', color: PLAYER_COLORS[1] },
        ]}
        {...callbacks}
      />,
    );

    expect(screen.getByText('Seats on This Phone (2)')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: new RegExp(`Seat 2 color ${PLAYER_COLORS[0]} \\(taken`) }),
    ).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Back' }));
    await user.click(screen.getByRole('button', { name: '📷 Scan QR' }));
    await user.click(screen.getByRole('button', { name: '+ Share Phone' }));
    await user.click(screen.getByRole('button', { name: 'Remove seat 2' }));
    const roomInput = screen.getByPlaceholderText('e.g. K7M2P9');
    await user.type(roomInput, '{Backspace}');
    await user.type(screen.getByPlaceholderText('Player 1 name'), '!');
    expect(callbacks.onBack).toHaveBeenCalledTimes(1);
    expect(callbacks.onScanJoinQr).toHaveBeenCalledTimes(1);
    expect(callbacks.onAddSeat).toHaveBeenCalledTimes(1);
    expect(callbacks.onRemoveSeat).toHaveBeenCalledWith(1);
    expect(callbacks.onChangeRoomId).toHaveBeenCalledWith('K7M2P');
    expect(callbacks.onUpdateSeat).toHaveBeenCalled();

    rerender(
      <PlayerLobby
        roomId="K7M2P9"
        seats={[{ id: 's1', name: 'Alice', color: PLAYER_COLORS[0] }]}
        pendingOfferRoomId="K7M2P9"
        {...callbacks}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Join Table (Show Return QR)' }));
    await user.click(screen.getByRole('button', { name: /Skip Wi-Fi/ }));
    expect(callbacks.onJoinTable).toHaveBeenCalledTimes(1);
    expect(callbacks.onJoinOfflineOnly).toHaveBeenCalledTimes(1);

    const opts = formatModeOptions();
    expect(opts.map((o) => o.value)).toEqual([
      'true_false',
      'more_or_less',
      'multiple_choice',
      'number_line',
    ]);
  });

  it('PlayerBetTray covers number_line slots, fallback slots, and Hide Bet reset; PlayerEstimateTray covers Hide Estimate', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();

    const { rerender, unmount } = render(
      <PlayerBetTray
        playerName="Alice"
        mode="number_line"
        tokenValues={[1, 5, 10]}
        usedTokens={[]}
        numberLine={{
          markers: [{ value: 100, display: '100', playerIds: ['p1'] }],
          slots: [
            { id: 'S0', label: '< 100', min: null, max: 100 },
            { id: 'S1', label: '> 100', min: 100, max: null },
          ],
        }}
        initialChoice="S0"
        initialToken={5}
        isLocked
        autoHideOnLock
        onSubmit={onSubmit}
      />,
    );

    expect(screen.getByText('< 100')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Show \/ Change Bet/ }));
    await user.click(screen.getByRole('button', { name: /> 100/ }));
    await user.click(screen.getByRole('button', { name: /Hide Bet/ }));
    expect(screen.getByText(/Bet Locked In/)).toBeInTheDocument();
    expect(screen.getByText('< 100')).toBeInTheDocument();

    rerender(
      <PlayerBetTray
        playerName="Alice"
        mode="number_line"
        tokenValues={[1, 5]}
        usedTokens={[]}
        numberLine={null}
        playerCount={3}
        onSubmit={onSubmit}
      />,
    );
    expect(screen.getByRole('button', { name: 'Slot S0 (< lowest)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Slot S3' })).toBeInTheDocument();
    unmount();

    render(
      <PlayerEstimateTray
        playerName="Alice"
        initialRaw="4200"
        isLocked
        autoHideOnLock
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByText(/Estimate Locked In/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Show \/ Change Estimate/ }));
    const estInput = screen.getByPlaceholderText(/384,400/);
    await user.clear(estInput);
    await user.click(screen.getByRole('button', { name: /Hide Estimate/ }));
    expect(screen.getByText(/Estimate Locked In/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Show \/ Change Estimate/ }));
    expect(screen.getByPlaceholderText(/384,400/)).toHaveValue('4200');
  });

  it('PlayerConnectionBar renders Keep Awake: Unavailable when enabled but inactive', () => {
    render(
      <PlayerConnectionBar
        roomId="ABC123"
        isRtcOpen={false}
        hasSnapshot={false}
        ownedSeats={[]}
        wakeLock={{
          supported: true,
          enabled: true,
          active: false,
          toggle: vi.fn(),
          setEnabled: vi.fn(),
        }}
        onScanSync={vi.fn()}
        onLeave={vi.fn()}
      />,
    );
    const btn = screen.getByRole('button', { name: 'Keep Awake: Unavailable' });
    expect(btn).toHaveAttribute('aria-pressed', 'true');
  });

  it('PlayerLobby keeps the same Table Code input mounted when pendingOfferRoomId clears', () => {
    const callbacks = {
      onJoinTable: vi.fn(),
      onBack: vi.fn(),
      onChangeRoomId: vi.fn(),
      onScanJoinQr: vi.fn(),
      onAddSeat: vi.fn(),
      onUpdateSeat: vi.fn(),
      onRemoveSeat: vi.fn(),
    };
    const { rerender } = render(
      <PlayerLobby
        roomId="K7M2P9"
        seats={[{ id: 's1', name: 'Alice', color: PLAYER_COLORS[0] }]}
        pendingOfferRoomId="K7M2P9"
        {...callbacks}
      />,
    );
    const beforeInput = screen.getByPlaceholderText('e.g. K7M2P9');
    rerender(
      <PlayerLobby
        roomId="K7M2P"
        seats={[{ id: 's1', name: 'Alice', color: PLAYER_COLORS[0] }]}
        pendingOfferRoomId={null}
        {...callbacks}
      />,
    );
    expect(screen.getByPlaceholderText('e.g. K7M2P9')).toBe(beforeInput);
  });

  it('ColorSwatchPicker renders all 24 colors including overflow palette for >12 players', () => {
    const selectedOverflow = OVERFLOW_PLAYER_COLORS[0];
    render(
      <ColorSwatchPicker
        selected={selectedOverflow}
        onChange={vi.fn()}
        disabledColors={PLAYER_COLORS}
        ariaPrefix="Pick"
      />,
    );
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(ALL_PLAYER_COLORS.length);
    expect(screen.getByRole('button', { name: `Pick ${selectedOverflow}` })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const enabledOthers = buttons.filter(
      (b) => !b.hasAttribute('disabled') && b.getAttribute('aria-pressed') === 'false',
    );
    expect(enabledOthers).toHaveLength(OVERFLOW_PLAYER_COLORS.length - 1);
  });
});

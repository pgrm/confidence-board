import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { StandingsCard } from '../src/ui/shared/StandingsCard';
import { useWakeLock } from '../src/ui/shared/useWakeLock';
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
});

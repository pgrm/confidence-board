import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { StandingsCard } from '../src/ui/shared/StandingsCard';
import { LocalHandoff } from '../src/ui/LocalHandoff';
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
});
